import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createOwner, pairId, signPost, verifyHead } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { local, jsonHeaders } from './local.mjs';

const site = { origin: 'https://one.example', peer: 'https://two.example' };
const pair = pairId(site.origin, site.peer);
const path = '/v3/changes';
const withdrawals = { lane: 'withdraw', after: 0, limit: 32 };

async function setup(t) {
  const directory = openDirectory({ path: ':memory:', pair });
  t.after(() => directory.close());
  const first = directory.changes(withdrawals);
  const observed = [];
  const pending = [];
  const api = await local(t, {
    ...directory,
    changes(input) {
      observed.push(input);
      const value = directory.changes(input);
      if (input.lane === 'state') pending.shift()?.();
      return value;
    },
  }, site);
  function probe() {
    return new Promise(resolve => pending.push(resolve));
  }
  const hint = state => ({ ...withdrawals, wait: { epoch: first.epoch, state } });
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn', pair };
  function post(version, text) {
    return signPost({
      ...key, action: 'publish', text, keywords: [], version,
      audience: 'public', contact: false, expiresAt: null,
    }, privateKey);
  }
  const withdraw = version => signPost({ ...key, action: 'withdraw', version }, privateKey);
  return { ...api, directory, first, observed, probe, hint, publish: post, withdraw };
}

test('wait only accepts a withdrawal cursor and a precise, valid epoch and state', async t => {
  const { post, observed, hint } = await setup(t);
  const good = hint(0);
  for (const wait of [null, true, {}, { epoch: good.wait.epoch }, { state: 0 },
    { ...good.wait, epoch: 'bad' }, { ...good.wait, state: -1 }, { ...good.wait, state: 0.5 },
    { ...good.wait, terms: ['京都'] }, { ...good.wait, state: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const response = await post(path, { ...good, wait });
    assert.equal(response.status, 400);
    assert.deepEqual(response.json(), { error: 'INVALID_INPUT' });
  }
  assert.equal((await post(path, { ...good, lane: 'state' })).status, 400);
  assert.equal(observed.length, 0);
});

test('no wait, new epoch, state backlog or withdrawal backlog return immediately', { timeout: 2000 }, async t => {
  const { post, directory, observed, first, hint, publish, withdraw } = await setup(t);
  assert.deepEqual((await post(path, withdrawals)).json(), first);
  assert.deepEqual((await post(path, {
    ...withdrawals, wait: { epoch: 'another-epoch-1234', state: 0 },
  })).json(), first);
  assert.deepEqual(observed, [withdrawals, withdrawals]);
  directory.submit(publish(1, '京都民宿'));
  assert.deepEqual((await post(path, hint(0))).json(), first);
  assert.deepEqual(observed.at(-1), { lane: 'state', after: 0, limit: 1 });
  const record = withdraw(2);
  directory.submit(record);
  const batch = (await post(path, hint(1))).json();
  assert.deepEqual(batch.items, [{ record }]);
  assert.deepEqual(observed.at(-1), withdrawals);
});

test('HTTP and MCP publish, conflict, edit and withdrawal each wake a caught-up peer', { timeout: 2500 }, async t => {
  const { probe, post, call, directory, first, hint, publish, withdraw } = await setup(t);
  let state = 0;
  async function pollAndWrite(record, mcp, conflict = false) {
    const ready = probe();
    const response = post(path, hint(state));
    await ready;
    if (mcp) {
      const result = await call('submit', record);
      assert.equal(result.isError, conflict);
    } else {
      const result = await post('/v1/submit', record);
      assert.equal(result.status, conflict ? 409 : 200);
    }
    const wake = await response;
    assert.equal(wake.status, 200);
    assert.equal(wake.headers['cache-control'], 'no-store');
    if (record.body.action === 'withdraw') {
      assert.deepEqual(wake.json().items, [{ record }]);
      return;
    }
    assert.deepEqual(wake.json(), first);
    const changes = (await post(path, { lane: 'state', after: state, limit: 32 })).json();
    assert.ok(changes.next > state);
    if (conflict) {
      const [a, b] = changes.items[0].conflict.map(verifyHead);
      assert.notEqual(a.digest, b.digest);
    } else {
      assert.deepEqual(changes.items, [{ record }]);
    }
    state = changes.next;
  }
  await pollAndWrite(publish(1, '京都民宿'), false);
  await pollAndWrite(publish(1, '不同的京都民宿'), true, true);
  await pollAndWrite(publish(2, '大阪民宿'), true);
  await pollAndWrite(publish(2, '不同的大阪民宿'), false, true);
  await pollAndWrite(withdraw(3), true);
  for (const lane of ['state', 'withdraw']) {
    assert.deepEqual(directory.progress(lane), { epoch: null, after: 0 });
  }
});

test('idle wait expires in three seconds with no periodic database reads', { timeout: 5500 }, async t => {
  const { observed, first, post, hint } = await setup(t);
  const start = performance.now();
  const response = await post(path, hint(0));
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 2900 && elapsed < 4500);
  assert.deepEqual(response.json(), first);
  assert.deepEqual(observed, [withdrawals, { lane: 'state', after: 0, limit: 1 }]);
});

test('a mesh wait preference cannot extend a paired wait', async t => {
  const { server, probe, first, post, hint } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const admitted = probe();
  const requestSeen = once(server, 'request');
  const reply = post(path, hint(0), { Prefer: 'wait=30' });
  const [, res] = await requestSeen;
  await admitted;
  assert.equal(res.socket.timeout, 10000);
  t.mock.timers.tick(2999);
  assert.equal(res.headersSent, false);
  t.mock.timers.tick(1);
  assert.deepEqual((await reply).json(), first);
});

test('eight pending requests bound waiting, disconnection frees a slot, close drains promptly', { timeout: 2400 }, async t => {
  const { server, probe, port, hint, first, post } = await setup(t);
  const input = hint(0);
  const closed = Promise.withResolvers();
  server.once('request', (_req, res) => res.once('close', closed.resolve));
  const ready = probe();
  const disconnected = request({
    host: '127.0.0.1', port, agent: false, method: 'POST', path, headers: jsonHeaders,
  });
  disconnected.on('error', () => {});
  disconnected.end(JSON.stringify(input));
  await ready;
  const allReady = Promise.all(Array.from({ length: 7 }, probe));
  const responses = Array.from({ length: 7 }, () => post(path, input));
  await allReady;
  assert.deepEqual((await post(path, input)).json(), first);
  disconnected.destroy();
  await closed.promise;
  const reused = probe();
  responses.push(post(path, input));
  await reused;
  await delay(5);
  const stopped = once(server, 'close');
  server.close();
  for (const response of await Promise.all(responses)) assert.deepEqual(response.json(), first);
  await stopped;
});
