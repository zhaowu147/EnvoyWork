import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { local, jsonHeaders } from './local.mjs';

const origin = 'http://localhost:7123';
const path = '/v6/changes';
const withdraw = { lane: 'withdraw', after: 0, limit: 32 };
const state = { ...withdraw, lane: 'state' };

function author() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn' };
  const pair = pairId(origin, 'http://localhost:7124');
  const publish = (group = pair, expiresAt = null) => signPost({
    ...key, action: 'publish', version: 1, text: '京都', keywords: [],
    audience: 'public', expiresAt, contact: false, ...(group ? { pair: group } : {}),
  }, privateKey);
  const remove = signPost({ ...key, pair, action: 'withdraw', version: 2 }, privateKey);
  return { publish, remove, pair };
}

async function setup(t) {
  const index = openMeshIndex({ path: ':memory:' });
  t.after(() => index.close());
  const first = index.changes(withdraw);
  const hint = (after = 0) => ({ ...withdraw, wait: { epoch: first.epoch, state: after } });
  const probes = [];
  const observed = { count: 0, alter: undefined };
  function changes(query) {
    observed.count++;
    const batch = index.changes(query);
    if (query.lane === 'state') probes.shift()?.();
    return observed.alter ? observed.alter(batch) : batch;
  }
  const gateway = await local(t, {}, { origin, mesh: { index: { ...index, changes }, neighbors: [] } });
  const ready = () => new Promise(resolve => probes.push(resolve));
  return { ...gateway, index, first, hint, ready, observed };
}

test('v6 changes is HTTP-only, isolates lanes and accepts no query data or invalid wait hint', async t => {
  const { post, send, rpc, observed, hint } = await setup(t);
  assert.equal((await send(path)).status, 405);
  assert.equal((await post('/v3/changes', withdraw)).status, 404);
  assert.equal((await post(path + '?terms=1', state)).status, 404);
  const { error } = (await rpc('tools/call', { name: 'meshChanges', arguments: state })).json();
  assert.equal(error.code, -32602);
  for (const bad of [
    { ...state, terms: ['test'] }, { ...state, limit: 33 }, { ...state, after: -1 },
    { ...hint(), lane: 'state' }, { ...hint(), wait: null }, hint(-1),
    { ...hint(), wait: { ...hint().wait, terms: [] } },
  ]) assert.equal((await post(path, bad)).status, 400);
  assert.equal(observed.count, 0);
});

test('mixed group evidence is bounded and a malformed batch never leaks its contents', async t => {
  const { index, post, hint, observed, first } = await setup(t);
  const { publish, remove } = author();
  for (const record of [publish(), publish(pairId(origin, 'http://localhost:7125'))]) index.merge({ record });
  const reply = await post(path, state);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.ok(isDeepStrictEqual(reply.json(), index.changes(state)) && reply.json().items.length === 2);
  assert.ok(isDeepStrictEqual((await post(path, hint())).json(), first));
  for (const record of [publish(null), publish(undefined, 1), remove, { ...publish(), signature: remove.signature }]) {
    observed.alter = batch => ({ ...batch, items: [{ record }] });
    const result = await post(path, state);
    assert.equal(result.status, 503);
    assert.deepEqual(result.json(), { error: 'UNAVAILABLE' });
  }
});

test('an index merge wakes state and withdrawal waiters, duplicate merges do not', { timeout: 3500 }, async t => {
  const { post, index, hint, first, ready, observed } = await setup(t);
  const { publish, remove } = author();
  const record = publish();
  const pending = ready();
  const reply = post(path, hint());
  await pending;
  index.merge({ record });
  assert.ok(isDeepStrictEqual((await reply).json(), first));
  const ordinary = (await post(path, state)).json();
  assert.ok(isDeepStrictEqual(ordinary.items, [{ record }]));
  let completed = false;
  const caughtUp = ready();
  const next = post(path, hint(ordinary.next)).then(response => {
    completed = true;
    return response;
  });
  await caughtUp;
  index.merge({ record });
  const count = observed.count;
  await delay(360);
  assert.ok(observed.count > count && !completed);
  index.merge({ record: remove });
  const batch = (await next).json();
  assert.ok(isDeepStrictEqual(batch.items, [{ record: remove }]));
  assert.ok(isDeepStrictEqual((await post(path, hint())).json(), batch));
  const stopped = observed.count;
  await delay(190);
  assert.equal(observed.count, stopped);
});

test('eight waiters share one lane probe per tick, release on disconnect and drain on close', { timeout: 3500 }, async t => {
  const { server, port, post, observed, ready, hint, first } = await setup(t);
  const disconnected = Promise.withResolvers();
  server.once('request', (_req, res) => res.once('close', disconnected.resolve));
  const started = ready();
  const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers: jsonHeaders });
  req.on('error', () => {});
  req.end(JSON.stringify(hint()));
  await started;
  const allReady = Promise.all(Array.from({ length: 7 }, ready));
  const replies = Array.from({ length: 7 }, () => post(path, hint()));
  await allReady;
  assert.ok(isDeepStrictEqual((await post(path, hint())).json(), first));
  const count = observed.count;
  await delay(350);
  const reads = observed.count - count;
  assert.ok(reads >= 2 && reads <= 8);
  req.destroy();
  await disconnected.promise;
  const reused = ready();
  replies.push(post(path, hint()));
  await reused;
  const closed = once(server, 'close');
  server.close();
  for (const reply of await Promise.all(replies)) assert.ok(isDeepStrictEqual(reply.json(), first));
  await closed;
  const stopped = observed.count;
  await delay(190);
  assert.equal(observed.count, stopped);
});

test('epoch change wakes a caught-up peer and probe failure is explicit', { timeout: 2500 }, async t => {
  const { post, hint, ready, observed } = await setup(t);
  const epoch = 'next-generation-id';
  const outdated = { ...withdraw, wait: { epoch, state: 0 } };
  assert.ok((await post(path, outdated)).json().epoch !== epoch);
  const start = ready();
  const reply = post(path, hint());
  await start;
  observed.alter = batch => ({ ...batch, epoch });
  assert.ok((await reply).json().epoch === epoch);
  const again = ready();
  const failed = post(path, outdated);
  await again;
  observed.alter = () => { throw new Error('unavailable'); };
  assert.deepEqual((await failed).json(), { error: 'UNAVAILABLE' });
});

test('idle index returns unchanged withdrawal progress after six seconds', { timeout: 9000 }, async t => {
  const { send, hint, first, observed } = await setup(t);
  const start = performance.now();
  const response = await send(path, {
    method: 'POST', headers: jsonHeaders, timeout: 8000, body: JSON.stringify(hint()),
  });
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 5900 && elapsed < 7800);
  assert.ok(isDeepStrictEqual(response.json(), first));
  assert.ok(observed.count > 2 && observed.count <= 84);
});
