import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { bucket } from '../actions.mjs';
import { createGateway } from '../index.mjs';
import { createMerge } from '../merge.mjs';
import { fail, limitOf } from '../wire.mjs';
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

test('sparse rounds shorten, probe again after a miss and recover a slower overlap', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  function tick(ms) {
    now += ms;
    t.mock.timers.tick(ms);
  }
  const keys = keysForOwner()('same');
  const charges = [];
  let reads = 0;
  const merge = createMerge({ read() { reads++; return missing; } }, { listening: true });
  const send = () => merge.enqueue(keys, new EventEmitter(), count => charges.push(count));

  async function isolated(ms) {
    const before = reads;
    const request = send();
    tick(ms - 1);
    assert.equal(reads, before);
    tick(1);
    assert.equal(reads, before + 1);
    assert.deepEqual(await request, [missing]);
  }

  for (let i = 0; i < 3; i++) await isolated(50);
  for (let i = 0; i < 15; i++) await isolated(2);
  await isolated(50);
  for (let i = 0; i < 15; i++) await isolated(2);
  assert.deepEqual(charges, Array(34).fill(1));

  const first = send();
  tick(49);
  const second = send();
  assert.equal(reads, 34);
  tick(1);
  assert.equal(reads, 35);
  await Promise.all([first, second]);
  assert.deepEqual(charges.slice(-2), [1, 0]);
  for (let i = 0; i < 3; i++) await isolated(50);
  await isolated(2);
});

test('disjoint rounds back off to a bounded probe and still catch a duplicate at 49 ms', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  function tick(ms) {
    now += ms;
    t.mock.timers.tick(ms);
  }

  const keys = keysForOwner();
  let reads = 0;
  const merge = createMerge({ read() { reads++; return missing; } }, { listening: true });
  async function quiet(rounds, ms) {
    for (let i = 0; i < rounds; i++) {
      const before = reads;
      const request = merge.enqueue(keys(before), new EventEmitter(), count => assert.equal(count, 1));
      tick(ms - 1);
      assert.equal(reads, before);
      tick(1);
      assert.equal(reads, before + 1);
      await request;
    }
  }

  await quiet(3, 50);
  for (const interval of [16, 16, 32, 64, 128]) {
    await quiet(interval - 1, 2);
    await quiet(1, 50);
  }
  await quiet(127, 2);

  // A disconnected probe must leave the next caller a full opportunity.
  const closed = new EventEmitter();
  const gone = assert.rejects(merge.enqueue(keys('gone'), closed, assert.fail), /UNAVAILABLE/);
  tick(25);
  closed.emit('close');
  await gone;
  assert.equal(closed.listenerCount('close'), 0);
  const before = reads;
  const charges = [];
  const send = () => merge.enqueue(keys('shared'), new EventEmitter(), cost => charges.push(cost));
  const first = send();
  tick(49);
  const second = send();
  assert.equal(reads, before);
  tick(1);
  assert.equal(reads, before + 1);
  assert.deepEqual(charges, [1, 0]);
  await Promise.all([first, second]);

  // An overlap resets even the longest interval to the initial schedule.
  await quiet(3, 50);
  for (let i = 0; i < 2; i++) {
    await quiet(15, 2);
    await quiet(1, 50);
  }

  // Local read pressure also resets the cadence after the early probes.
  const debit = bucket(240);
  debit(240, 'read');
  const blocked = merge.enqueue(keys('denied'), new EventEmitter(), count => debit(count, 'read'));
  tick(2);
  await assert.rejects(blocked, { code: 'CAPACITY' });
  await quiet(3, 50);
  await quiet(15, 2);
  await quiet(1, 50);
});

test('refused and disconnected overlaps cannot prolong a short cycle or pay for a late arrival', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = keysForOwner();
  const reads = [];
  const charges = [];
  const merge = createMerge({
    read({ id }) { reads.push(id); return missing; },
  }, { listening: true });
  const otherOwner = keysForOwner();
  const send = input => merge.enqueue(input, new EventEmitter(), count => charges.push(count));
  for (const id of ['a', 'b', 'c']) {
    // Equal IDs at different addresses are disjoint even in one round.
    const requests = [send(keys(id)), send(otherOwner(id))];
    t.mock.timers.tick(50);
    await Promise.all(requests);
  }
  assert.deepEqual(reads, ['a', 'a', 'b', 'b', 'c', 'c']);
  const kept = send(keys('d'));
  const closed = new EventEmitter();
  const gone = assert.rejects(merge.enqueue(keys('d'), closed, assert.fail), /UNAVAILABLE/);
  closed.emit('close');
  const denied = assert.rejects(merge.enqueue(keys('d', 'e'), new EventEmitter(), count => {
    assert.equal(count, 1);
    throw new Error('CAPACITY');
  }), /CAPACITY/);

  now += 2; // Input can arrive before the overdue short timer runs.
  const late = send(keys('d'));
  assert.deepEqual(reads.slice(6), ['d']);
  t.mock.timers.tick(2);
  assert.deepEqual(reads.slice(6), ['d', 'd']);
  await Promise.all([kept, gone, denied, late]);
  assert.deepEqual(charges, Array(8).fill(1));
});

test('a read-budget refusal restores the next three quiet windows even without an admission', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = keysForOwner();
  for (const mixed of [false, true]) {
    const debit = bucket(240);
    const charges = [];
    const reads = [];
    const merge = createMerge({
      read({ id }) { reads.push(id); return missing; },
    }, { listening: true });
    const send = (...ids) => merge.enqueue(keys(...ids), new EventEmitter(), count => {
      charges.push(count);
      debit(count, 'read', 8);
    });
    async function quiet(ms) {
      const before = reads.length;
      const request = send('single');
      t.mock.timers.tick(ms - 1);
      assert.equal(reads.length, before);
      t.mock.timers.tick(1);
      assert.equal(reads.length, before + 1);
      assert.deepEqual(await request, [missing]);
    }

    // Freeze refill independently of the timers. Leave eight reserved tokens
    // plus one spendable token only in the mixed round.
    debit(mixed ? 228 : 229, 'read');
    for (let i = 0; i < 3; i++) await quiet(50);
    const denied = assert.rejects(send('a', 'b'), error =>
      error.code === 'CAPACITY' && limitOf(error) === 'read');
    const accepted = mixed && send('a');
    t.mock.timers.tick(1);
    assert.deepEqual(charges, [1, 1, 1]);
    t.mock.timers.tick(1);
    assert.deepEqual(charges, mixed ? [1, 1, 1, 2, 1] : [1, 1, 1, 2]);
    await denied;
    if (mixed) assert.deepEqual(await accepted, [missing]);
    assert.deepEqual(reads.slice(3), mixed ? ['a'] : []);
    debit(8, 'read');
    assert.throws(() => debit(1, 'read'), { code: 'CAPACITY' });

    now += 1000;
    for (let i = 0; i < 3; i++) await quiet(50);
    await quiet(2);
    assert.equal(charges.length, reads.length + 1);
  }
});

test('unrelated debit errors and even a tagged backend failure cannot trigger pressure recovery', async t => {
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = keysForOwner();
  let reads = 0;
  const merge = createMerge({
    read({ id }) {
      if (id === 'backend') fail('CAPACITY', 'read');
      reads++;
      return missing;
    },
  }, { listening: true });
  const send = (id, charge = () => {}) => merge.enqueue(keys(id), new EventEmitter(), charge);
  for (let i = 0; i < 3; i++) {
    const request = send('warm');
    t.mock.timers.tick(50);
    await request;
  }
  const rejected = [
    assert.rejects(send('unmarked', () => fail('CAPACITY')), { code: 'CAPACITY' }),
    assert.rejects(send('other', () => fail('CAPACITY', 'search')), { code: 'CAPACITY' }),
    assert.rejects(send('failure', () => fail('UNAVAILABLE')), { code: 'UNAVAILABLE' }),
    assert.rejects(send('backend'), { code: 'CAPACITY' }),
  ];
  t.mock.timers.tick(2);
  await Promise.all(rejected);
  const next = send('next');
  t.mock.timers.tick(2);
  assert.equal(reads, 4);
  assert.deepEqual(await next, [missing]);
});
