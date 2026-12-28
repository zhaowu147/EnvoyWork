import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOwner, signPost } from '../../../core/index.mjs';
import { createFinder } from '../index.mjs';

const node = 'https://directory.example';
const query = { terms: ['京都'] };
const invalid = { code: 'INVALID_INPUT' };

function posts(count) {
  const { owner, privateKey } = createOwner();
  return Array.from({ length: count }, (_, index) => signPost({
    action: 'publish', owner, id: String(index), version: 1, text: '京都民宿',
    keywords: [], audience: 'public', expiresAt: null, contact: false,
  }, privateKey));
}

function page(records, cursor = null) {
  return { scope: 'local', records, cursor };
}

function active(record) {
  return { scope: 'local', status: 'active', record };
}

function finder(search, read) {
  return createFinder({ channel: { node, search, read } });
}

test('one empty page may be followed, a non-empty cursor is not a negative result', async () => {
  const records = posts(3);
  const searches = [];
  let reads = 0;
  const client = finder(input => {
    searches.push(input);
    if (!input.cursor) return page([], 'next');
    if (input.cursor === 'next') return page(records.slice(0, 1), 'rest');
    return page(records.slice(1));
  }, ({ id }) => {
    reads++;
    return active(records[Number(id)]);
  });
  const result = await client.find({ ...query, limit: 3 });
  assert.equal(result.status, 'found');
  assert.deepEqual(result.records, records);
  assert.equal(reads, 3);
  assert.deepEqual(searches, [
    { ...query, limit: 3 }, { ...query, cursor: 'next', limit: 3 },
    { ...query, cursor: 'rest', limit: 2 },
  ]);
});

test('three pages maximum, bound continuation, one voluntary retry, no automatic restart', async () => {
  const [record] = posts(1);
  let calls = 0;
  const search = ({ cursor }) => {
    calls++;
    if (cursor === '3') return page([record]);
    return page([], String(Number(cursor ?? 0) + 1));
  };
  const client = finder(search, () => active(record));
  const result = await client.find(query);
  assert.equal(result.status, 'partial');
  assert.equal(result.cursor, '3');
  assert.equal(calls, 3);
  const request = { ...query, cursor: result.cursor };
  await assert.rejects(client.find({ ...request, terms: ['大阪'] }), invalid);
  await assert.rejects(finder(search, () => active(record)).find(request), invalid);
  assert.equal(calls, 3);
  assert.deepEqual((await client.find(request)).records, [record]);
  assert.deepEqual((await client.find(request)).records, [record]);
  await assert.rejects(client.find(request), invalid);
  assert.equal(calls, 5);
});

test('budget counts failed reads and never fetches an uncheckable tail', async () => {
  const records = posts(4);
  let pages = 0;
  let reads = 0;
  const client = finder(({ limit }) => {
    pages++;
    return page(records.slice(0, limit), 'more');
  }, ({ id }) => {
    reads++;
    if (id === '0') throw new Error('offline');
    return active(records[Number(id)]);
  });
  const result = await client.find({ ...query, limit: 2 });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.records, [records[1]]);
  assert.equal(result.cursor, 'more');
  assert.equal(pages, 1);
  assert.equal(reads, 2);
});

test('a repeated cursor stops the loop instead of issuing a false empty result', async () => {
  let calls = 0;
  const client = finder(() => {
    calls++;
    return page([], 'same');
  }, () => null);
  const result = await client.find(query);
  assert.equal(calls, 2);
  assert.equal(result.status, 'partial');
  assert.equal(result.cursor, null);
});

test('concurrent conflict invalidates the pending read even when it returns a signed original', async () => {
  const [record] = posts(1);
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  let first = true;
  const client = finder(() => page([record]), () => {
    if (!first) return { scope: 'local', status: 'conflict', record: null };
    first = false;
    started.resolve();
    return late.promise;
  });
  const pending = client.find(query);
  await started.promise;
  assert.equal((await client.find(query)).status, 'partial');
  late.resolve(active(record));
  const result = await pending;
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.records, []);
});

test('stalled transports keep their slots after timeout and cannot accumulate in a queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  async function advance(ms) {
    now += ms;
    t.mock.timers.tick(ms);
    await nextTurn();
  }
  const stalled = Promise.withResolvers();
  let calls = 0;
  let finished = 0;
  const client = finder(() => {
    calls++;
    return stalled.promise;
  }, () => null);
  const pending = Array.from({ length: 4 }, () => client.find(query).finally(() => { finished++; }));
  await nextTurn();
  assert.equal(calls, 4);
  await advance(3001);
  assert.equal(finished, 0);
  assert.equal((await client.find(query)).status, 'unavailable');
  assert.equal(calls, 4);
  await advance(4998);
  assert.equal(finished, 0);
  await advance(1);
  assert.equal(finished, 4);
  for (const result of await Promise.all(pending)) assert.equal(result.status, 'unavailable');
  assert.equal((await client.find(query)).status, 'unavailable');
  assert.equal(calls, 4);
  stalled.resolve(page([]));
  await nextTurn();
  assert.equal((await client.find(query)).status, 'empty');
  assert.equal(calls, 5);
});

test('a changed directory cannot receive a read or be reported as the original source', async () => {
  const [record] = posts(1);
  let reads = 0;
  const channel = {
    node,
    search() {
      this.node = 'https://another.example';
      return page([record]);
    },
    read() {
      reads++;
      return active(record);
    },
  };
  const result = await createFinder({ channel }).find(query);
  assert.equal(result.status, 'unavailable');
  assert.equal(reads, 0);
  assert.deepEqual(result.records, []);
});
