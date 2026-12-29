import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { jsonHeaders, local, received } from './local.mjs';

const origin = 'http://localhost:7411';
const peer = 'http://localhost:7412';
const pair = pairId(origin, peer);
const path = '/v1/read';

async function fixture(t, options = { mergeReads: true }) {
  const db = openDirectory({ path: ':memory:', pair });
  t.after(() => db.close());
  const { owner, privateKey } = createOwner();
  const keys = ['a', 'b', 'c'].map(id => ({ owner, id }));
  const publish = (key, version) => signPost({
    ...key, version, pair, action: 'publish', audience: 'public', contact: false,
    text: 'synthetic ' + version, keywords: [], expiresAt: null,
  }, privateKey);
  for (const key of keys) db.submit(publish(key, 1));
  const reads = [];
  const client = await local(t, {
    ...db,
    read(key) {
      reads.push(key.id);
      return db.read(key);
    },
  }, { origin, peer, batchRead: true, ...options });
  return { ...client, keys, reads, publish, privateKey };
}

async function overlap(client) {
  const { keys: [a, b, c], server } = client;
  const first = received(server);
  const http = client.post(path, { keys: [b, a] });
  await first;
  const second = received(server);
  const mcp = client.call('readBatch', { keys: [a, c, b] });
  await second;
  return { http, mcp };
}

function summary(result) {
  assert.equal(result.scope, 'local');
  return result.items.map(({ id, status, record }) => [id, status, record.body.version]);
}

test('batch reads are independent by default', async t => {
  const client = await fixture(t, {});
  const { http, mcp } = await overlap(client);
  assert.equal((await http).status, 200);
  assert.equal((await mcp).structuredContent.items.length, 3);
  assert.deepEqual(client.reads, ['b', 'a', 'a', 'c', 'b']);
});

test('two real timers and paired directories keep different local states for the same original', async t => {
  const left = await fixture(t);
  const db = openDirectory({ path: ':memory:', pair });
  t.after(() => db.close());
  const key = left.keys[0];
  db.submit(left.publish(key, 1));
  db.submit(signPost({ ...key, action: 'withdraw', version: 2, pair }, left.privateKey));
  const right = await local(t, db, { origin: peer, peer: origin, batchRead: true, mergeReads: true });
  const input = { keys: [key] };
  const [http, mcp] = await Promise.all([left.post(path, input), right.call('readBatch', input)]);
  assert.equal(http.json().items[0].status, 'active');
  assert.equal(mcp.structuredContent.items[0].status, 'withdrawn');
});

test('a real mixed burst accounts for every logical key and keeps each caller’s order', async t => {
  const lines = [];
  t.mock.method(process.stderr, 'write', (line, done) => {
    lines.push(JSON.parse(line));
    done();
    return true;
  });
  const db = openDirectory({ path: ':memory:', pair });
  t.after(() => db.close());
  const keys = Array.from({ length: 5 }, (_, i) => {
    const { owner, privateKey } = createOwner();
    const key = { owner, id: String(i) };
    db.submit(signPost({
      ...key, version: 1, pair, action: 'publish', audience: 'public',
      contact: false, text: 'synthetic', keywords: [], expiresAt: null,
    }, privateKey));
    return key;
  });
  const client = await local(t, db, { origin, peer, batchRead: true, mergeReads: true, metrics: true });
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const offset = i % keys.length;
    const input = { keys: [...keys.slice(offset), ...keys.slice(0, offset)] };
    const data = i % 2 ? (await client.call('readBatch', input)).structuredContent
      : (await client.post(path, input)).json();
    assert.equal(data.items.length, 5);
    assert.ok(data.items.every((item, j) => item.status === 'active'
      && item.owner === input.keys[j].owner && item.id === input.keys[j].id));
  }));
  const closed = once(client.server, 'close');
  client.server.close();
  await closed;
  assert.equal(lines.length, 1);
  const { ok, readKeys, mergedKeys } = lines[0];
  assert.equal(ok, 12);
  // Real scheduling can split the burst across rounds. Every round reads all five keys.
  assert.equal(readKeys + mergedKeys, 60);
  assert.equal(readKeys % 5, 0);
  assert.ok(readKeys >= 5 && mergedKeys > 0);
});

test('HTTP and MCP share one round, observe edits and withdrawals, and preserve order', async t => {
  const client = await fixture(t);
  t.mock.method(performance, 'now', () => 1);
  const { keys: [a, b], reads, post, call, privateKey, publish } = client;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { http, mcp } = await overlap(client);
  assert.deepEqual(reads, []);
  assert.equal((await post(path, a)).json().record.body.version, 1);
  assert.deepEqual(reads, ['a']);

  assert.equal((await post('/v1/submit', publish(a, 2))).json().status, 'stored');
  const withdraw = signPost({ ...b, action: 'withdraw', version: 2, pair }, privateKey);
  assert.equal((await call('submit', withdraw)).structuredContent.status, 'withdrawn');
  assert.deepEqual(reads, ['a']);
  t.mock.timers.tick(50);
  const edited = ['a', 'active', 2];
  const withdrawn = ['b', 'withdrawn', 2];
  assert.deepEqual(summary((await http).json()), [withdrawn, edited]);
  assert.deepEqual(summary((await mcp).structuredContent), [edited, ['c', 'active', 1], withdrawn]);
  assert.deepEqual(reads.slice(1).sort(), ['a', 'b', 'c']);

  assert.equal((await post('/v1/submit', publish(a, 3))).json().status, 'stored');
  const next = received(client.server);
  const reply = post(path, { keys: [a] });
  await next;
  t.mock.timers.tick(50);
  assert.deepEqual(summary((await reply).json()), [['a', 'active', 3]]);
  assert.equal(reads.length, 5);
});

test('a short HTTP and MCP round reads a new withdrawal and restores the full window', async t => {
  const client = await fixture(t);
  const { keys: [a, b], reads, post, privateKey, server } = client;
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 3; i++) {
    const arrived = received(server);
    const reply = post(path, { keys: [b] });
    await arrived;
    t.mock.timers.tick(50);
    assert.equal((await reply).json().items[0].status, 'active');
  }

  const { http, mcp } = await overlap(client);
  t.mock.timers.tick(1);
  const withdrawal = signPost({ ...b, action: 'withdraw', version: 2, pair }, privateKey);
  assert.equal((await post('/v1/submit', withdrawal)).json().status, 'withdrawn');
  assert.deepEqual(reads, ['b', 'b', 'b']);
  t.mock.timers.tick(1);
  assert.deepEqual(reads.slice(3), ['b', 'a', 'c']);
  assert.deepEqual(summary((await http).json())[0], ['b', 'withdrawn', 2]);
  assert.deepEqual(summary((await mcp).structuredContent)[2], ['b', 'withdrawn', 2]);

  const arrived = received(server);
  const next = post(path, { keys: [a] });
  await arrived;
  t.mock.timers.tick(49);
  assert.equal(reads.length, 6);
  t.mock.timers.tick(1);
  assert.equal((await next).status, 200);
  assert.equal(reads.length, 7);
});

test('a disconnected leader leaves no extra reads or delay for the remaining client', async t => {
  const { server, port, keys, reads, post } = await fixture(t);
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = received(server);
  const req = request({
    host: '127.0.0.1', port, path, method: 'POST', headers: jsonHeaders, agent: false,
  });
  req.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  req.end(JSON.stringify({ keys }));
  const res = await pending;
  assert.equal(res.writableEnded, false);
  t.mock.timers.tick(40);
  const next = received(server);
  const survivor = post(path, { keys: keys.slice(0, 1) });
  await next;
  const closed = once(res, 'close');
  req.destroy();
  await closed;
  assert.deepEqual(reads, []);
  t.mock.timers.tick(10);
  assert.equal((await survivor).status, 200);
  assert.deepEqual(reads, ['a']);
});

test('shutdown rejects both waiting transports before the merge timer fires', async t => {
  const client = await fixture(t);
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { http, mcp } = await overlap(client);
  const closed = once(client.server, 'close');
  client.server.close();
  const reply = await http;
  assert.equal(reply.status, 503);
  assert.deepEqual(reply.json(), { error: 'UNAVAILABLE' });
  const result = await mcp;
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { error: 'UNAVAILABLE' });
  await closed;
  t.mock.timers.tick(100);
  assert.deepEqual(client.reads, []);
});
