import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createPeopleSearch } from '../people.mjs';
import { createRotation } from '../rotation.mjs';

const epoch = randomBytes(16).toString('base64url');
const start = 1_800_000_000_000;
const capacity = { code: 'CAPACITY' };
const invalid = { code: 'INVALID_INPUT' };

function rows(count) {
  return Object.freeze(Array.from({ length: count }, (_, slot) =>
    Object.freeze({ slot, owner: String(slot), id: 'p', revision: 1, rank: 1 })));
}

function request(stamp = start, term = 'a') {
  return {
    requestId: [epoch, stamp, randomBytes(16).toString('base64url')].join('.'),
    must: [[term]], prefer: [], limit: 5, owner: null, cursor: null,
  };
}

function read(rotation, query, candidates, now = start) {
  return rotation.page({ query, now, collect: () => candidates, resolve: ref => ref.slot });
}

test('only two session limits, usage exposes totals alone', () => {
  for (const value of [null, 0, 4097, '8192', 8193]) {
    assert.throws(() => createPeopleSearch(epoch, null, value), invalid);
  }
  for (const value of [undefined, 4096, 8192]) {
    assert.deepEqual(createPeopleSearch(epoch, null, value).usage(), {
      sessionLimit: value ?? 4096, sessions: 0, pools: 0, pages: 0, references: 0,
    });
  }
});

test('8192 live sessions retain retries, continuation and unordered expiry', () => {
  const rotation = createRotation(epoch, 8192);
  const candidates = rows(10);
  const original = request(start + 30_000);
  const first = read(rotation, original, candidates);
  for (let i = 1; i < 8192; i++) {
    read(rotation, request(start - (i % 2)), candidates);
  }
  assert.throws(() => read(rotation, request(), candidates), capacity);
  assert.deepEqual(read(rotation, original, candidates), first);
  const second = read(rotation, { ...original, cursor: first.cursor }, candidates);
  assert.equal(new Set([...first.records, ...second.records]).size, 10);
  assert.equal(rotation.usage().pages, 8193);
  assert.deepEqual(read(rotation, original, candidates, start + 119_999), first);
  assert.equal(rotation.usage().sessions, 4096);
  assert.deepEqual(read(rotation, original, candidates, start + 120_000), first);
  assert.equal(rotation.usage().sessions, 1);
  assert.equal(rotation.usage().pools, 0);
  assert.throws(() => read(rotation, original, candidates, start + 150_000), invalid);
  read(rotation, request(start + 150_000), [], start + 150_000);
  assert.deepEqual(rotation.usage(), {
    sessionLimit: 8192, sessions: 1, pools: 0, pages: 1, references: 0,
  });
});

test('pools survive earlier session expiration, only refreshed pools remain after idle cutoff', () => {
  const rotation = createRotation(epoch);
  const candidates = rows(1);
  for (let i = 0; i < 4096; i++) {
    read(rotation, request(start - 119_999, String(i)), candidates);
  }
  const fresh = request(start + 1);
  assert.throws(() => read(rotation, fresh, candidates, start + 1), capacity);
  assert.deepEqual(rotation.usage(), {
    sessionLimit: 4096, pools: 4096, sessions: 0, pages: 0, references: 4096,
  });
  for (let i = 0; i < 4096; i += 3) {
    read(rotation, request(start + 1, String(i)), candidates, start + 1);
  }
  read(rotation, request(start + 120_000), [], start + 120_000);
  assert.equal(rotation.usage().pools, 1366);
  read(rotation, request(start + 120_001), [], start + 120_001);
  assert.equal(rotation.usage().pools, 0);
  assert.equal(rotation.usage().references, 0);
});

test('larger session setting does not expand reference or page budgets', () => {
  const rotation = createRotation(epoch, 8192);
  const candidates = rows(16_384);
  for (let i = 0; i < 16; i++) read(rotation, request(start, String(i)), candidates);
  assert.equal(rotation.usage().references, 262_144);
  assert.throws(() => read(rotation, request(), rows(1)), capacity);
  let original = request(start, '0');
  let first = read(rotation, original, candidates);
  let page = first;
  while (rotation.usage().pages < 32_768) {
    if (page.cursor) {
      page = read(rotation, { ...original, cursor: page.cursor }, candidates);
    } else {
      original = request(start, '0');
      first = read(rotation, original, candidates);
      page = first;
    }
  }
  const before = rotation.usage();
  assert.ok(page.cursor);
  assert.deepEqual(read(rotation, original, candidates), first);
  assert.throws(() => read(rotation, { ...original, cursor: page.cursor }, candidates), capacity);
  assert.throws(() => read(rotation, request(start, '0'), candidates), capacity);
  assert.deepEqual(rotation.usage(), before);
});
