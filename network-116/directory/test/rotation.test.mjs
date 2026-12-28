import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { newPeopleRequest, parsePeople } from '../../core/people.mjs';
import { createRotation } from '../rotation.mjs';

const time = 1_800_000_000_000;
const epoch = () => randomBytes(16).toString('base64url');

function ref(i, rank = 1) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(i);
  return Object.freeze({ owner: 'ew1:' + bytes.toString('base64url'), id: 'p' + i,
    slot: i + 1, revision: 1, rank });
}

function query(generation, limit = 3, issued = time) {
  const requestId = newPeopleRequest(generation).replace(/\.[0-9]{13}\./, '.' + issued + '.');
  return { mode: 'people', must: [['京都', 'Kyoto'], ['民宿']], requestId, limit };
}

// Synthetic index and resolver. Integration in the directory additionally
// checks the real record, expiry, matching fields, revision and signatures.
function fixture(size) {
  const generation = epoch();
  const rotation = createRotation(generation);
  const rows = Object.freeze(Array.from({ length: size }, (_, i) => ref(i)));
  const current = new Map(rows.map(r => [r.slot, r]));
  function resolve(r) {
    const live = current.get(r.slot);
    return live?.revision === r.revision && live.owner === r.owner && live.id === r.id ? r : null;
  }
  return {
    rows, current, generation, resolve,
    next: (limit, issued) => query(generation, limit, issued),
    read(input, overrides = {}) {
      return rotation.page({ query: parsePeople(input), now: time,
        collect: () => rows, resolve, ...overrides });
    },
  };
}

const owners = page => page.records.map(row => row.owner);
const unique = items => new Set(items).size;

function allPages(f, input, first) {
  const result = owners(first);
  let { cursor } = first;
  while (cursor) {
    const page = f.read({ ...input, cursor }, { collect: () => assert.fail('late collect') });
    result.push(...owners(page));
    cursor = page.cursor;
    assert.ok(result.length <= f.rows.length);
  }
  return result;
}

test('A through G: A leads each batch, six tied addresses exhaust one round; pages are independent', () => {
  const f = fixture(7);
  const rows = Object.freeze([ref(0, 10), ...f.rows.slice(1)]);
  const requests = Array.from({ length: 3 }, () => f.next());
  const pages = requests.map(q => f.read(q, { collect: () => rows }));
  assert.ok(pages.every(p => p.records.length === 3 && p.records[0].owner === rows[0].owner));
  assert.equal(unique(pages.flatMap(p => owners(p).slice(1))), 6);
  for (const i of [1, 0, 2]) {
    const sequence = allPages(f, requests[i], pages[i]);
    assert.equal(sequence.length, 7);
    assert.equal(unique(sequence), 7);
    assert.deepEqual(f.read(requests[i]), pages[i]);
  }
});

test('five simultaneous 20-address requests cover 100; repeats never collect or advance', async () => {
  const f = fixture(100);
  const jobs = Array.from({ length: 5 }, () => f.next(20));
  const answers = await Promise.all(jobs.map(q => Promise.resolve().then(() => f.read(q))));
  assert.equal(unique(answers.flatMap(owners)), 100);
  for (const [i, q] of jobs.entries()) {
    const reordered = { ...q, must: [['民宿'], [' kyoto ', '京都']] };
    assert.deepEqual(f.read(reordered, { collect: () => assert.fail('retry collect') }), answers[i]);
  }
});

test('variable batch sizes across many round boundaries retain skipped addresses', () => {
  for (const count of [1, 2, 3, 5, 7, 11, 19, 21, 37]) {
    const f = fixture(count);
    const stream = [];
    for (let i = 0; i < 60; i++) {
      const limit = [3, 5, 1, 4, 20, 7][i % 6];
      const q = f.next(limit);
      const page = f.read(q);
      assert.equal(unique(owners(page)), Math.min(count, limit));
      const full = allPages(f, q, page);
      assert.equal(full.length, count);
      assert.equal(unique(full), count);
      stream.push(...owners(page));
      while (stream.length >= count) assert.equal(unique(stream.splice(0, count)), count);
    }
  }
});

test('same-address refresh, changed representative, reshuffled input and unrelated ranks preserve position', () => {
  const f = fixture(12);
  const q = f.next(2);
  const first = f.read(q);
  const secondPage = f.read({ ...q, cursor: first.cursor });
  const changed = secondPage.records[0];
  const refreshed = { ...changed, id: 'new-best', revision: 2 };
  const high = ref(100, 10);
  f.current.set(high.slot, high);
  f.current.set(changed.slot, refreshed);
  const rows = [high, ...f.rows.toReversed().map(r => r === changed ? refreshed : { ...r })];
  const next = f.read({ ...f.next(3), must: [['民宿'], ['kyoto', '京都', '京都']] },
    { collect: () => rows });
  assert.deepEqual(owners(next), [high.owner, ...owners(secondPage)]);
  assert.equal(next.records[1].id, 'new-best');
  const retry = f.read({ ...q, cursor: first.cursor });
  assert.ok(!owners(retry).includes(changed.owner));
  assert.equal(retry.records.length, 2);
  const remaining = f.read(f.next(8), { collect: () => rows.slice(1).reverse() });
  assert.equal(unique([...owners(first), ...owners(secondPage), ...owners(remaining)]), 12);
});

test('expansion uses rank then id, has independent cursors and consumes no public positions', () => {
  const f = fixture(6);
  const q = f.next(2);
  const first = f.read(q);
  const expected = f.read({ ...q, cursor: first.cursor });
  const owner = f.rows[0].owner;
  const posts = ['z', 'B', 'b', 'a'].map((id, index) => ({
    ...f.rows[0], slot: 20 + index, id, rank: id === 'z' ? 10 : 1,
  }));
  for (const row of posts) f.current.set(row.slot, row);
  const detail = { ...f.next(2), owner };
  const a = f.read(detail, { collect: () => Object.freeze(posts) });
  const b = f.read({ ...detail, cursor: a.cursor });
  assert.deepEqual([...a.records, ...b.records].map(r => r.id), ['z', 'B', 'a', 'b']);
  assert.equal(b.cursor, null);
  assert.deepEqual(owners(f.read(f.next(2))), owners(expected));
});

test('withdrawn, expired, hidden and revised entries leave holes filled only from unassigned positions', () => {
  const f = fixture(13);
  const q = f.next(3);
  const first = f.read(q);
  const second = f.read({ ...q, cursor: first.cursor });
  const later = f.read({ ...q, cursor: second.cursor });
  const [withdrawn, replaced] = first.records;
  const expired = second.records[0];
  const hidden = later.records[1];
  for (const stale of [withdrawn, expired, hidden]) f.current.delete(stale.slot);
  f.current.set(replaced.slot, { ...replaced, revision: 2 });
  const retry = f.read(q);
  const retry2 = f.read({ ...q, cursor: first.cursor });
  const retry3 = f.read({ ...q, cursor: second.cursor });
  const seen = [retry, retry2, retry3].flatMap(owners);
  assert.equal(seen.length, 9);
  assert.equal(unique(seen), 9);
  assert.deepEqual(new Set(seen), new Set(f.rows.filter(r => f.resolve(r)).map(r => r.owner)));
  assert.deepEqual(f.read(q), retry);
  assert.equal(retry3.cursor, null);
  assert.deepEqual(f.read({ ...q, cursor: later.cursor }), { records: [], cursor: null });
});

test('cursor, request, epoch, conditions, limit and owner are bound; expiration cannot rewind', () => {
  const f = fixture(10);
  const q = f.next(2);
  const page = f.read(q);
  const other = f.next(2);
  const otherPage = f.read(other);
  const bad = [
    { ...q, must: [['其他']] }, { ...q, prefer: [['翻译']] }, { ...q, limit: 3 },
    { ...q, owner: f.rows[0].owner }, { ...q, cursor: otherPage.cursor },
    { ...f.next(2), cursor: page.cursor }, { ...q, cursor: 'unknown' },
    query(epoch(), 2), f.next(2, time + 30_001), f.next(2, time - 120_000),
  ];
  for (const input of bad) {
    assert.throws(() => f.read(input, { collect: () => assert.fail('must reject before collect') }),
      { code: 'INVALID_INPUT' });
  }
  assert.equal(f.read(f.next(2, time + 30_000)).records.length, 2);
  assert.deepEqual(f.read(q, { now: time + 119_999 }), page);
  assert.throws(() => f.read(q, { now: time + 120_000 }), { code: 'INVALID_INPUT' });
  assert.throws(() => f.read(q), { code: 'INVALID_INPUT' });
});

test('failed collect, resolution, replacement and overflow leave positions unconsumed', () => {
  const f = fixture(12);
  const q = f.next();
  const first = f.read(q);
  const second = { ...q, cursor: first.cursor };
  const next = f.next();
  const fail = () => { throw new Error('local failure'); };
  assert.throws(() => f.read(next, { collect: fail }), /local failure/);
  assert.throws(() => f.read(next, { collect: () => Array(16_385) }), { code: 'CAPACITY' });
  function failSecond() {
    let count = 0;
    return r => ++count === 2 ? fail() : f.resolve(r);
  }
  assert.throws(() => f.read(next, { resolve: failSecond() }), /local failure/);
  assert.throws(() => f.read(second, { resolve: failSecond() }), /local failure/);
  const continuation = f.read(second);
  assert.deepEqual(owners(f.read(next)), owners(continuation));
  f.current.delete(first.records[0].slot);
  assert.throws(() => f.read(q, { resolve: failSecond() }), /local failure/);
  const repaired = f.read(q);
  const future = f.read(f.next());
  assert.equal(repaired.records.at(-1).owner, future.records[0].owner);
});

test('live request capacity refuses new work without forgetting earlier assignments', () => {
  const f = fixture(1);
  const q = f.next();
  const first = f.read(q);
  for (let i = 1; i < 4096; i++) f.read(f.next());
  assert.throws(() => f.read(f.next()), { code: 'CAPACITY' });
  assert.deepEqual(f.read(q), first);
  assert.equal(f.read(f.next(1, time + 120_000), { now: time + 120_000 }).records.length, 1);
});

test('condition pools stay separate and a skipped live slot is not charged to the public round', () => {
  const f = fixture(12);
  const q = f.next(3);
  const first = f.read(q);
  const order = allPages(f, q, first);
  for (let i = 0; i < 3; i++) {
    f.read({ ...f.next(), prefer: [['另一个条件']] });
    f.read({ ...f.next(), must: [['另一个必需组']] });
  }
  const skip = order[3];
  const page = f.read(f.next(), { resolve: row => row.owner === skip ? null : f.resolve(row) });
  assert.deepEqual(owners(page), order.slice(4, 7));
  assert.deepEqual(owners(f.read(f.next())), [skip, ...order.slice(7, 9)]);
  assert.deepEqual(owners(f.read(f.next())), order.slice(9));
});

test('a full reference budget permits shared orders, denies new pools and recovers at expiry', () => {
  const f = fixture(16_384);
  const q = f.next(20);
  const page = f.read(q);
  const expected = f.read({ ...q, cursor: page.cursor });
  for (let i = 1; i < 16; i++) f.read({ ...f.next(), must: [['组' + i]] });
  const extra = { ...f.next(), must: [['额外']] };
  assert.throws(() => f.read(extra), { code: 'CAPACITY' });
  assert.deepEqual(f.read(q), page);
  assert.deepEqual(owners(f.read(f.next(20))), owners(expected));
  const now = time + 120_000;
  const input = { ...f.next(20, now), must: extra.must };
  assert.equal(f.read(input, { now }).records.length, 20);
});

test('successive same-address edits share unchanged positions within the reference budget', () => {
  const f = fixture(2048);
  const seen = new Set();
  const q = f.next(8);
  const first = f.read(q);
  const changed = first.records[0];
  for (const row of first.records) seen.add(row.owner);
  const rows = f.rows.slice();
  for (let i = 1; i < 256; i++) {
    const updated = Object.freeze({ ...changed, revision: i + 1 });
    f.current.set(updated.slot, updated);
    rows[changed.slot - 1] = updated;
    const page = f.read(f.next(8), { collect: () => rows });
    assert.equal(page.records.length, 8);
    for (const row of page.records) seen.add(row.owner);
  }
  assert.equal(seen.size, f.rows.length);
  const retry = f.read(q);
  assert.equal(retry.records.length, 8);
  assert.ok(!owners(retry).includes(changed.owner));
});
