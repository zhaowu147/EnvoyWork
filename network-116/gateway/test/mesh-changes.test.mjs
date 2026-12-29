import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { jsonHeaders, local, received } from './local.mjs';

const origin = 'http://localhost:7123';
const path = '/v6/changes';
const withdraw = { lane: 'withdraw', after: 0, limit: 32 };
const state = { ...withdraw, lane: 'state' };
const preference = { Prefer: 'wait=30' };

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

test('combined, duplicated and unsupported preferences keep the six-second ceiling', async t => {
  const { server, post, hint, first } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const value of [
    ['wait=30', 'wait=30'], ['wait=30', 'other'], 'wait=30, wait=30', 'wait=30, other',
    'wait=30; other', 'wait=030', 'wait=31', 'Wait=30', 'wait = 30', 'wait="30"',
  ]) {
    const admitted = received(server);
    const reply = post(path, hint(), { Prefer: value });
    const res = await admitted;
    if (Array.isArray(value)) assert.deepEqual(res.req.headersDistinct.prefer, value);
    assert.equal(res.socket.timeout, 10000);
    t.mock.timers.tick(5999);
    assert.equal(res.headersSent, false);
    t.mock.timers.tick(1);
    assert.deepEqual((await reply).json(), first);
  }
});

test('a preference cannot extend a direct, invalid, stale or backlogged request', async t => {
  const { server, index, post, hint, first } = await setup(t);
  const calls = [];
  server.on('connection', socket => calls.push(t.mock.method(socket, 'setTimeout')));
  for (const input of [withdraw, state, { ...hint(), wait: { epoch: 'old-generation-id', state: 0 } }]) {
    assert.equal((await post(path, input, preference)).status, 200);
  }
  for (const input of [{ ...hint(), lane: 'state' }, hint(-1), { ...hint(), limit: 0 }]) {
    assert.equal((await post(path, input, preference)).status, 400);
  }
  const { publish, remove } = author();
  index.merge({ record: publish() });
  assert.deepEqual((await post(path, hint(), preference)).json(), first);
  index.merge({ record: remove });
  const batch = (await post(path, hint(), preference)).json();
  assert.ok(isDeepStrictEqual(batch.items, [{ record: remove }]));
  assert.equal(calls.length, 8);
  for (const fn of calls) assert.ok(fn.mock.calls.every(call => call.arguments[0] <= 10000));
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
  const { post, index, hint, first, ready, observed, server } = await setup(t);
  const { publish, remove } = author();
  const record = publish();
  const pending = ready();
  const reply = post(path, hint());
  await pending;
  const admitted = received(server);
  const extended = post(path, hint(), preference);
  const { socket } = await admitted;
  assert.equal(socket.timeout, 31500);
  const restore = t.mock.method(socket, 'setTimeout');
  index.merge({ record });
  assert.ok(isDeepStrictEqual((await reply).json(), first));
  assert.deepEqual((await extended).json(), first);
  assert.equal(restore.mock.calls[0].arguments[0], 10000);
  const ordinary = (await post(path, state)).json();
  assert.ok(isDeepStrictEqual(ordinary.items, [{ record }]));
  let completed = false;
  const caughtUp = ready();
  const next = post(path, hint(ordinary.next)).then(response => {
    completed = true;
    return response;
  });
  await caughtUp;
  const listening = received(server);
  const extendedNext = post(path, hint(ordinary.next), preference);
  const waiting = await listening;
  assert.equal(waiting.socket.timeout, 31500);
  index.merge({ record });
  const count = observed.count;
  await delay(360);
  assert.ok(observed.count > count && !completed);
  assert.equal(waiting.headersSent, false);
  index.merge({ record: remove });
  const batch = (await next).json();
  assert.ok(isDeepStrictEqual(batch.items, [{ record: remove }]));
  assert.ok(isDeepStrictEqual((await extendedNext).json(), batch));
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
  const req = request({
    host: '127.0.0.1', port, path, method: 'POST', agent: false, headers: { ...jsonHeaders, ...preference },
  });
  req.on('error', () => {});
  req.end(JSON.stringify(hint()));
  await started;
  const allReady = Promise.all(Array.from({ length: 7 }, ready));
  const replies = Array.from({ length: 7 }, (_, i) => post(path, hint(), i % 2 ? preference : {}));
  await allReady;
  assert.ok(isDeepStrictEqual((await post(path, hint())).json(), first));
  let overflow;
  server.once('connection', socket => { overflow = t.mock.method(socket, 'setTimeout'); });
  assert.deepEqual((await post(path, hint(), preference)).json(), first);
  assert.ok(overflow.mock.calls.every(call => call.arguments[0] <= 10000));
  const count = observed.count;
  await delay(350);
  const reads = observed.count - count;
  assert.ok(reads >= 2 && reads <= 8);
  req.destroy();
  await disconnected.promise;
  const reused = received(server);
  replies.push(post(path, hint(), preference));
  assert.equal((await reused).socket.timeout, 31500);
  const closed = once(server, 'close');
  server.close();
  for (const reply of await Promise.all(replies)) assert.ok(isDeepStrictEqual(reply.json(), first));
  await closed;
  const stopped = observed.count;
  await delay(190);
  assert.equal(observed.count, stopped);
});

test('epoch change wakes a caught-up peer and probe failure is explicit', { timeout: 2500 }, async t => {
  const { post, hint, ready, observed, server } = await setup(t);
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
  const admitted = received(server);
  const extended = post(path, outdated, preference);
  const { socket } = await admitted;
  assert.equal(socket.timeout, 31500);
  const restore = t.mock.method(socket, 'setTimeout');
  observed.alter = () => { throw new Error('unavailable'); };
  assert.deepEqual((await failed).json(), { error: 'UNAVAILABLE' });
  assert.deepEqual((await extended).json(), { error: 'UNAVAILABLE' });
  assert.equal(restore.mock.calls[0].arguments[0], 10000);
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

test('pipelined waits extend only the active socket and recheck withdrawals at expiry', async t => {
  const { server, port, ready, hint, index } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const responses = [];
  server.on('request', (_req, res) => responses.push(res));
  const body = JSON.stringify(hint());
  const message = 'POST /v6/changes HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n'
    + 'Content-Length: ' + Buffer.byteLength(body) + '\r\n';
  const legacy = message + '\r\n' + body;
  const long = message + 'Prefer: wait=30\r\n';
  const pending = Promise.all([ready(), ready(), ready()]);
  const client = connect({ host: '127.0.0.1', port });
  t.after(() => client.destroy());
  const closed = once(client, 'close');
  let text = '';
  client.setEncoding('utf8').on('data', chunk => { text += chunk; });
  client.write(legacy + long + '\r\n' + body + long + 'Connection: close\r\n\r\n' + body);
  await pending;
  const [first, second, third] = responses;
  const { socket } = first;
  assert.equal(socket.timeout, 10000);
  assert.equal(second.socket, null);
  const assigned = once(second, 'socket');
  t.mock.timers.tick(6000);
  await assigned;
  assert.equal(socket.timeout, 31500);
  assert.equal(third.socket, null);
  const timers = t.mock.method(socket, 'setTimeout');
  t.mock.timers.tick(23999);
  const { remove } = author();
  index.merge({ record: remove });
  t.mock.timers.tick(1);
  await closed;
  assert.equal(text.split('HTTP/1.1 200').length - 1, 3);
  assert.equal(text.split(remove.signature).length - 1, 2);
  assert.deepEqual(timers.mock.calls.map(call => call.arguments[0]), [10000]);
});

test('a 30-second idle wait keeps a reusable socket and shutdown ends the next wait', { timeout: 35000 }, async t => {
  const { server, port, hint, first } = await setup(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const timeouts = [];
  server.on('request', req => timeouts.push(req.socket.timeout));
  async function poll(input) {
    const req = request({
      host: '127.0.0.1', port, path, agent, method: 'POST',
      headers: { ...jsonHeaders, ...preference },
      signal: AbortSignal.timeout(input.wait ? 31500 : 1500),
    });
    const response = once(req, 'response');
    req.end(JSON.stringify(input));
    const [res] = await response;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), first);
    return { reused: req.reusedSocket, connection: res.headers.connection };
  }

  assert.equal((await poll(withdraw)).reused, false);
  const start = performance.now();
  const admitted = received(server);
  const idle = poll(hint());
  const { socket } = await admitted;
  assert.equal(socket.timeout, 31500);
  assert.equal(server.timeout, 10000);
  assert.equal(server.headersTimeout, 5000);
  assert.equal(server.requestTimeout, 10000);
  assert.equal((await idle).reused, true);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 29900 && elapsed < 31500);
  assert.equal((await poll(withdraw)).reused, true);

  const again = received(server);
  const pending = poll(hint());
  assert.equal((await again).socket, socket);
  assert.equal(socket.timeout, 31500);
  const closing = once(server, 'close');
  server.close();
  assert.equal((await pending).connection, 'close');
  await closing;
  assert.deepEqual(timeouts, [10000, 10000, 10000, 10000]);
  t.diagnostic('Idle response after ' + Math.round(elapsed) + ' ms');
});
