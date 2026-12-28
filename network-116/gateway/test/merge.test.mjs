import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { createGateway } from '../index.mjs';
import { local, received, unused } from './local.mjs';

const enabled = {
  origin: 'http://localhost:7411', peer: 'http://localhost:7412',
  batchRead: true, mergeReads: true,
};
const path = '/v1/read';
const missing = { status: 'missing', record: null };

function keysForOwner() {
  const { owner } = createOwner();
  return (...ids) => ids.map(id => ({ owner, id: String(id) }));
}

// Resolve after enqueue, without waiting for the response or firing the timer.
async function queue(client, keys, mcp = false) {
  const ready = received(client.server);
  const reply = mcp
    ? client.call('readBatch', { keys }).then(result => result.structuredContent)
    : client.post(path, { keys }).then(response => response.json());
  await ready;
  return { reply };
}

test('merging is boolean and only available on paired batch gateways', () => {
  const directory = { ...unused, changes() {} };
  const create = options => createGateway({ directory, ...options });
  assert.doesNotThrow(() => create({ mergeReads: false }));
  for (const mergeReads of ['on', 'false', 0, 1, null, {}]) {
    assert.throws(() => create({ ...enabled, mergeReads }), /INVALID_MERGE_READS/);
  }
  assert.throws(() => create({ ...enabled, peer: undefined }), /INVALID_MERGE_READS/);
  assert.throws(() => create({ ...enabled, batchRead: false }), /INVALID_MERGE_READS/);
});

test('arrival order, whole-batch refusal, untouched reserve and key accounting on both transports', async t => {
  const lines = [];
  t.mock.method(process.stderr, 'write', (line, done) => {
    lines.push(JSON.parse(line));
    done();
    return true;
  });
  t.mock.method(performance, 'now', () => 1);
  const reads = [];
  const client = await local(t, {
    changes() {},
    read(key) { reads.push(key.id); return missing; },
    search() { return { records: [], cursor: null }; },
  }, { ...enabled, metrics: true, singleReadReserve: 8 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = keysForOwner();
  assert.equal((await client.post(path, { keys: keys(1, 1) })).status, 400);
  assert.equal((await client.call('readBatch', { keys: keys(1, 2, 3, 4, 5, 6) })).isError, true);

  const first = [];
  for (let i = 0; i < 230; i += 5) {
    first.push((await queue(client, keys(i, i + 1, i + 2, i + 3, i + 4))).reply);
  }
  // Only two more unique keys fit. A rejected batch must not make any of
  // its keys free for a later batch, even if part of that batch overlaps.
  const tooMany = await queue(client, keys('a', 'b', 'c'), true);
  const accepted = await queue(client, keys('a', 'd'));
  const mixed = await queue(client, keys('d', 'e', 'a'));
  const duplicate = await queue(client, keys('d', 'a'), true);
  const split1 = await queue(client, keys('b'));
  const split2 = await queue(client, keys('e'), true);
  assert.equal(reads.length, 0);
  t.mock.timers.tick(50);
  for (const page of await Promise.all(first)) assert.equal(page.items.length, 5);
  for (const denied of [tooMany, mixed, split1, split2]) {
    assert.deepEqual(await denied.reply, { error: 'CAPACITY' });
  }
  assert.deepEqual((await accepted.reply).items.map(item => item.id), ['a', 'd']);
  assert.deepEqual((await duplicate.reply).items.map(item => item.id), ['d', 'a']);
  assert.equal(reads.length, 232);
  assert.equal(new Set(reads).size, 232);
  const [key] = keys('a');
  for (let i = 0; i < 7; i++) assert.equal((await client.post(path, key)).status, 200);
  const query = { terms: ['synthetic'] };
  assert.equal((await client.call('search', query)).isError, false);
  assert.equal((await client.post(path, key)).status, 429);
  assert.equal((await client.post('/v1/search', query)).status, 429);

  const closed = once(client.server, 'close');
  client.server.close();
  await closed;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].readKeys, 239);
  assert.equal(lines[0].mergedKeys, 2);
  assert.deepEqual(lines[0].capacityByReason, { read: 5, search: 1 });
  assert.equal(lines[0].operations.readBatch.requests, 54);
  assert.ok(!JSON.stringify(lines).includes(key.owner));
});

test('failed originals affect just the batches using them, with no retry or partial results', async t => {
  const keys = keysForOwner();
  const other = keysForOwner();
  let fail = true;
  const [broken] = keys('same');
  const reads = [];
  const client = await local(t, {
    changes() {},
    read({ owner, id }) {
      reads.push(id);
      if (fail && owner === broken.owner && id === broken.id) throw new Error('private failure');
      if (id === 'invalid') return { status: 'active', record: null };
      return missing;
    },
  }, enabled);
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = await queue(client, keys('ok', 'same'));
  const shared = await queue(client, keys('same', 'more'), true);
  const invalid = await queue(client, keys('invalid', 'more'));
  const healthy = await queue(client, [...other('same'), ...keys('more', 'ok')], true);
  t.mock.timers.tick(50);
  for (const request of [failed, shared, invalid]) {
    assert.deepEqual(await request.reply, { error: 'UNAVAILABLE' });
  }
  assert.equal((await healthy.reply).items.length, 3);
  assert.deepEqual(reads.sort(), ['invalid', 'more', 'ok', 'same', 'same']);
  fail = false;
  const next = await queue(client, [broken]);
  t.mock.timers.tick(50);
  assert.equal((await next.reply).items[0].status, 'missing');
  assert.equal(reads.length, 6);
});

test('the first deadline never slides or absorbs arrivals after the timer is due', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const keys = keysForOwner()('same');
  let reads = 0;
  const client = await local(t, {
    changes() {},
    read() { reads++; return missing; },
  }, enabled);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await queue(client, keys);
  now += 49;
  t.mock.timers.tick(49);
  const second = await queue(client, keys, true);
  assert.equal(reads, 0);
  now++;
  t.mock.timers.tick(1);
  await Promise.all([first.reply, second.reply]);
  assert.equal(reads, 1);
  const third = await queue(client, keys);
  now += 51;
  const fourth = await queue(client, keys);
  assert.equal(reads, 2);
  t.mock.timers.tick(50);
  await Promise.all([third.reply, fourth.reply]);
  assert.equal(reads, 3);
});
