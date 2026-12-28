import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { request } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { hashMail, mailId } from '../../core/mail.mjs';
import { signCard } from '../../core/mesh.mjs';
import { createGateway } from '../index.mjs';
import { createMetrics, markCapacity, markOperation, markRead } from '../metrics.mjs';
import { jsonHeaders, local, unused } from './local.mjs';

function capture(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (line, callback) => {
    lines.push(line);
    callback();
    return true;
  });
  return lines;
}

function counts(row, requests, ok, rejected, unavailable, capacity = 0) {
  assert.deepEqual(Object.keys(row).sort(), [
    'capacity', 'durationUs', 'maxUs', 'ok', 'rejected', 'requests', 'unavailable',
  ]);
  assert.deepEqual([row.requests, row.ok, row.rejected, row.unavailable, row.capacity],
    [requests, ok, rejected, unavailable, capacity]);
  assert.ok(Number.isSafeInteger(row.durationUs) && Number.isSafeInteger(row.maxUs)
    && row.durationUs >= row.maxUs && row.maxUs >= 0);
}

async function stop(server) {
  const closed = once(server, 'close');
  server.close();
  await closed;
}

test('optional switches require booleans and metrics are silent by default', async t => {
  const lines = capture(t);
  for (const config of [{ metrics: 'aggregate' }, { batchRead: 1 }, { proxySocket: 1 }]) {
    assert.throws(() => createGateway({ directory: unused, ...config }), /INVALID/);
  }
  const { server, send } = await local(t);
  assert.equal((await send('/')).status, 200);
  assert.equal((await send('/metrics')).status, 404);
  await stop(server);
  assert.equal(lines.length, 0);
});

test('shutdown summary omits request details and counts failed RPC tools despite HTTP 200', async t => {
  const lines = capture(t);
  const { owner } = createOwner();
  const secret = 'synthetic-sensitive-value';
  const config = {
    origin: 'http://localhost:7551', peer: 'http://localhost:7552', batchRead: true, metrics: true,
  };
  const client = await local(t, {
    changes() {},
    read() { return { status: 'missing', record: null }; },
    search() { throw Object.assign(new Error(secret), { code: 'CAPACITY' }); },
    submit() { throw new Error(secret); },
  }, config);
  const key = { owner, id: secret };
  assert.equal((await client.post('/v1/read', key)).status, 200);
  assert.equal((await client.post('/v1/read', { keys: [key] })).status, 200);
  assert.equal((await client.post('/v1/read', { keys: [key, key] })).status, 400);
  assert.equal((await client.call('readBatch', { keys: [key] })).isError, false);
  assert.equal((await client.call('readBatch', { keys: [] })).isError, true);
  assert.equal((await client.call('search', { terms: [secret] })).isError, true);
  const pair = (await client.send('/')).json().pair;
  const record = { body: { action: 'withdraw', pair, owner, id: secret }, signature: secret };
  assert.equal((await client.call('submit', record)).isError, true);
  assert.equal((await client.post('/v1/submit', record)).status, 503);
  assert.equal((await client.rpc('tools/call', { name: secret })).status, 200);
  assert.equal((await client.rpc(secret)).status, 200);
  assert.equal((await client.send('/' + secret)).status, 404);
  assert.equal((await client.send('/metrics')).status, 404);
  assert.equal(lines.length, 0);
  await stop(client.server);
  assert.equal(lines.length, 1);
  const [line] = lines;
  for (const value of [secret, owner, pair, config.origin, config.peer, '127.0.0.1']) {
    assert.ok(!line.includes(value));
  }
  const { event, operations, readKeys, mergedKeys, peakInFlight, capacityByReason, ...totals } = JSON.parse(line);
  assert.equal(event, 'gateway_metrics');
  assert.equal(readKeys, 3);
  assert.equal(mergedKeys, 0);
  assert.equal(peakInFlight, 1);
  assert.deepEqual(capacityByReason, { backend: 1 });
  counts(totals, 13, 4, 7, 2, 1);
  assert.deepEqual(Object.keys(operations).sort(), ['home', 'mcp', 'other', 'read', 'readBatch', 'search', 'submit']);
  counts(operations.readBatch, 4, 2, 2, 0);
  counts(operations.search, 1, 0, 1, 0, 1);
  counts(operations.submit, 2, 0, 0, 2);
  counts(operations.mcp, 2, 0, 2, 0);
  counts(operations.other, 2, 0, 2, 0);
});

test('an interrupted request is counted once as unavailable', async t => {
  const lines = capture(t);
  const { server, port } = await local(t, {}, { metrics: true });
  const started = once(server, 'request');
  const req = request({
    host: '127.0.0.1', port, agent: false, method: 'POST', path: '/v1/read',
    headers: { ...jsonHeaders, 'Content-Length': '8' },
  });
  req.on('error', () => {});
  req.write('{');
  const [, res] = await started;
  const closed = once(res, 'close');
  req.destroy();
  await closed;
  await stop(server);
  assert.equal(lines.length, 1);
  const totals = JSON.parse(lines[0]);
  counts(totals.operations.read, 1, 0, 0, 1);
  assert.equal(totals.readKeys, 0);
  assert.deepEqual(totals.capacityByReason, {});
});

test('only admitted keys count, including a failed batch, and a refusal charges no keys', async t => {
  const lines = capture(t);
  t.mock.method(performance, 'now', () => 1);
  const { owner } = createOwner();
  const keys = Array.from({ length: 5 }, (_, i) => ({ owner, id: String(i) }));
  let reads = 0;
  const client = await local(t, {
    changes() {},
    read() {
      // The gateway cannot infer a narrower reason from a backend label.
      if (++reads === 1) throw Object.assign(new Error(), { code: 'CAPACITY', reason: 'entry' });
      return { status: 'missing', record: null };
    },
    search: () => ({ records: [], cursor: null }),
  }, {
    origin: 'http://localhost:7551', peer: 'http://localhost:7552', batchRead: true, metrics: true,
  });
  const batch = () => client.post('/v1/read', { keys });
  assert.equal((await batch()).status, 429);
  for (let i = 0; i < 46; i++) assert.equal((await batch()).status, 200);
  const query = { terms: ['synthetic'] };
  assert.equal((await client.post('/v1/search', query)).status, 200);
  const denied = await client.call('readBatch', { keys });
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.structuredContent, { error: 'CAPACITY' });
  assert.equal((await client.call('readBatch', { keys: keys.slice(1) })).isError, false);
  assert.equal((await client.post('/v1/read', keys[0])).status, 429);
  assert.equal((await client.call('search', query)).isError, true);
  await stop(client.server);
  const totals = JSON.parse(lines[0]);
  assert.equal(totals.requests, 52);
  assert.equal(totals.readKeys, 239);
  assert.equal(reads, 235);
  assert.equal(totals.capacity, 4);
  assert.deepEqual(totals.capacityByReason, { backend: 1, read: 2, search: 1 });
  counts(totals.operations.readBatch, 49, 47, 2, 0, 2);
});

test('submission, mail, mesh and incremental gates keep separate reasons', async t => {
  const lines = capture(t);
  t.mock.method(performance, 'now', () => 1);
  const { owner, privateKey } = createOwner();
  const changes = ({ lane }) => ({ epoch: 'A'.repeat(22), lane, next: 0, more: false, items: [] });
  const index = {
    key: owner, peopleEpoch: 'A'.repeat(22), changes,
    signCard: body => signCard(body, privateKey),
    search: () => ({ records: [], cursor: null }),
  };
  const mailbox = {
    key: createOwner().owner,
    handle() { throw Object.assign(new Error(), { code: 'CAPACITY' }); },
  };
  const client = await local(t, { changes }, {
    metrics: true, origin: 'http://localhost:7551', peer: 'http://localhost:7552',
    mesh: { index, neighbors: [] }, mailbox,
  });
  async function exhaust(path, input, count, status) {
    for (let i = 0; i < count; i++) assert.equal((await client.post(path, input)).status, status);
    assert.equal((await client.post(path, input)).status, 429);
  }
  // The submit guard precedes signature checks and must remain independent for withdrawal.
  await exhaust('/v1/submit', {}, 64, 400);
  await exhaust('/v1/submit', { body: { action: 'withdraw' } }, 64, 400);
  const page = { lane: 'state', after: 0, limit: 1 };
  await exhaust('/v3/changes', page, 32, 200);
  await exhaust('/v6/changes', page, 32, 200);
  await exhaust('/v6/search', { terms: ['synthetic'] }, 120, 200);
  const status = { action: 'status', box: createOwner().owner, mid: mailId(), digest: hashMail({}) };
  await exhaust('/v5/mail', status, 96, 429);
  await stop(client.server);
  const totals = JSON.parse(lines[0]);
  assert.equal(totals.readKeys, 0);
  assert.equal(totals.capacity, 102);
  assert.deepEqual(totals.capacityByReason, {
    publish: 1, withdraw: 1, changes: 1, meshChanges: 1, meshSearch: 1, mailRate: 1, backend: 96,
  });
});

test('an oversized reply is a response refusal, invalid reads perform no work', async t => {
  const lines = capture(t);
  const client = await local(t, {
    search: () => ({ records: [], cursor: 'x'.repeat(4 * 1024 * 1024) }),
  }, { metrics: true });
  assert.equal((await client.call('read', {})).isError, true);
  const reply = await client.post('/v1/search', { terms: ['synthetic'] });
  assert.equal(reply.status, 429);
  assert.deepEqual(reply.json(), { error: 'CAPACITY' });
  await stop(client.server);
  const totals = JSON.parse(lines[0]);
  assert.equal(totals.readKeys, 0);
  assert.equal(totals.capacity, 1);
  assert.deepEqual(totals.capacityByReason, { response: 1 });
});

test('window rollover retains occupied slots but assigns work only on completion', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lines = [];
  const output = new EventEmitter();
  output.write = (line, done) => {
    lines.push(JSON.parse(line));
    done();
  };
  const server = new EventEmitter();
  const observe = createMetrics(server, output);
  server.emit('listening');
  const batch = new EventEmitter();
  const denied = new EventEmitter();
  observe(batch);
  observe.inFlight(1);
  markRead(batch, 5);
  observe(denied);
  observe.inFlight(2);
  markCapacity(denied, 'untrusted-label');
  Object.assign(denied, { writableFinished: true, statusCode: 429 }).emit('finish');
  observe.inFlight(1);
  t.mock.timers.tick(60_000);
  Object.assign(batch, { writableFinished: true, statusCode: 200 }).emit('finish');
  observe.inFlight(0);
  server.emit('close');
  assert.deepEqual(lines.map(row => [row.readKeys, row.peakInFlight, row.capacityByReason]), [
    [0, 2, { other: 1 }], [5, 1, {}],
  ]);
});

test('one minute windows coalesce under backpressure, then stop without accumulating timers', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lines = [];
  const output = new EventEmitter();
  output.writableNeedDrain = true;
  output.write = (line, done) => {
    lines.push(line);
    done();
  };
  const server = new EventEmitter();
  const observe = createMetrics(server, output);
  server.emit('listening');
  function answer(name) {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: true });
    observe(res);
    markOperation(res, name);
    res.emit('finish');
    res.emit('close');
  }
  for (let i = 0; i < 5; i++) {
    answer('unknown-' + i);
    t.mock.timers.tick(60_000);
  }
  assert.equal(lines.length, 0);
  output.writableNeedDrain = false;
  t.mock.timers.tick(60_000);
  assert.equal(lines.length, 1);
  const { operations } = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(operations), ['other']);
  counts(operations.other, 5, 5, 0, 0);
  t.mock.timers.tick(60_000);
  assert.equal(lines.length, 1);
  answer('search');
  server.emit('close');
  t.mock.timers.tick(60_000);
  assert.equal(lines.length, 2);
  counts(JSON.parse(lines[1]).operations.search, 1, 1, 0, 0);
});

test('a broken diagnostics pipe is contained and releases its listener', async () => {
  const output = new Writable({
    write(_line, _encoding, done) { done(new Error('sink closed')); },
  });
  const closed = new Promise(resolve => output.once('close', resolve));
  const server = new EventEmitter();
  const observe = createMetrics(server, output);
  const response = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 200 });
  observe(response);
  response.emit('finish');
  server.emit('close');
  await closed;
  assert.equal(output.listenerCount('error'), 0);
});
