import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifyPost } from '../../core/index.mjs';
import { author, diskFixture, open } from './helpers.mjs';

const conflict = { code: 'CONFLICT', message: 'CONFLICT' };
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const empty = { records: [], cursor: null };

test('anonymous read and search track signed versions, withdrawal and restart', t => {
  const disk = diskFixture(t);
  const db = disk.open();
  const { key, post, withdraw } = author();
  const first = post('京都民宿', 1, { keywords: ['民泊運営'] });
  const second = post('大阪民宿', 2);
  const last = withdraw(3);
  assert.deepEqual(db.read(key), { status: 'missing', record: null });
  assert.throws(() => db.submit(second), conflict);
  assert.throws(() => db.submit(withdraw(1)), conflict);
  const stored = db.submit(first);
  const reordered = Object.fromEntries(Object.entries(first.body).reverse());
  assert.deepEqual(db.submit({ body: reordered, signature: first.signature }), stored);
  assert.throws(() => db.submit(last), conflict);
  assert.deepEqual(db.search({ terms: ['京都', '民泊'] }), { records: [first], cursor: null });
  assert.deepEqual(verifyPost(db.read(key).record), first.body);
  db.submit(second);
  assert.throws(() => db.submit(first), conflict);
  assert.deepEqual(db.search({ terms: ['京都'] }), empty);
  assert.deepEqual(db.search({ terms: ['民泊'] }), empty);
  assert.deepEqual(db.search({ terms: ['大阪'] }).records, [second]);
  assert.deepEqual(db.read(key), { status: 'active', record: second });
  const receipt = db.submit(last);
  db.close();

  const reopened = disk.open();
  assert.deepEqual(reopened.submit(last), receipt);
  for (const stale of [first, second, post('同版', 3), post('新版', 4), withdraw(4)]) {
    assert.throws(() => reopened.submit(stale), conflict);
  }
  assert.deepEqual(reopened.read(key), { status: 'withdrawn', record: last });
  assert.deepEqual(reopened.search({ terms: ['民宿'] }), empty);
});

test('bad signatures cannot hide an original, even with a matching or higher version', t => {
  const db = open(t);
  const a = author();
  const b = author();
  const first = a.post('京都民宿');
  const other = b.post('同编号');
  db.submit(first);
  for (const change of [
    { text: '大阪民宿' }, { keywords: ['民泊'] }, { audience: 'private' },
    { contact: true }, { version: 2 }, { version: 10_000 }, { owner: b.key.owner },
  ]) {
    assert.throws(() => db.submit({ ...first, body: { ...first.body, ...change } }), invalid);
  }
  assert.throws(() => db.submit({ ...first, permit: 'legacy' }), invalid);
  assert.throws(() => db.submit({ body: a.withdraw(2).body, signature: b.withdraw(2).signature }), invalid);
  assert.deepEqual(db.read(a.key), { status: 'active', record: first });
  db.submit(other);
  assert.deepEqual(db.read(b.key), { status: 'active', record: other });
  assert.deepEqual(db.search({ terms: ['京都'] }).records, [first]);
});

test('two signed bodies suspend the version durably until a consecutive resolution', t => {
  const disk = diskFixture(t);
  const first = disk.open();
  const second = disk.open();
  const { key, post } = author();
  const initial = post('京都民宿');
  const competing = post('京都民宿', 1, { keywords: ['異文'] });
  first.submit(initial);
  assert.throws(() => second.submit(competing), conflict);
  assert.deepEqual(first.read(key), { status: 'conflict', record: null });
  first.close();
  second.close();
  const db = disk.open();
  for (const record of [initial, competing, post('跳版', 3)]) {
    assert.throws(() => db.submit(record), conflict);
    assert.deepEqual(db.read(key), { status: 'conflict', record: null });
    assert.deepEqual(db.search({ terms: ['京都'] }), empty);
  }
  const resolved = post('大阪民宿', 2);
  db.submit(resolved);
  assert.throws(() => db.submit(competing), conflict);
  assert.deepEqual(db.read(key), { status: 'active', record: resolved });
  assert.deepEqual(db.search({ terms: ['大阪'] }).records, [resolved]);
});

test('a signed withdrawal wins against a competing publication in either order', t => {
  const db = open(t);
  for (const mode of ['withdraw-first', 'publish-first', 'suspended', 'next-version']) {
    const { key, post, withdraw } = author();
    db.submit(post('京都民宿'));
    const next = post('大阪民宿', 2);
    const last = withdraw(mode === 'next-version' ? 3 : 2);
    if (mode !== 'withdraw-first') db.submit(next);
    if (mode === 'suspended' || mode === 'next-version') {
      assert.throws(() => db.submit(post('奈良民宿', 2)), conflict);
    }
    assert.equal(db.submit(last).status, 'withdrawn');
    assert.throws(() => db.submit(next), conflict);
    assert.deepEqual(db.read(key), { status: 'withdrawn', record: last });
    assert.deepEqual(db.search({ terms: ['民宿'] }), empty);
  }
});

test('deadlines apply at equality, beyond cleanup batches and across a backward clock step', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const disk = diskFixture(t);
  let db = disk.open();
  const { key, post, withdraw } = author();
  const entries = [];
  for (let i = 0; i < 25; i++) {
    const record = post('周末有空', 1, { id: String(i), expiresAt: now + 50 });
    db.submit(record);
    entries.push(record);
  }
  const longTerm = post('长期');
  db.submit(longTerm);
  assert.equal(db.search({ terms: ['周末'], limit: 50 }).records.length, 25);
  t.mock.timers.tick(50);
  assert.deepEqual(db.search({ terms: ['周末'] }), empty);
  db.close();
  t.mock.timers.setTime(now);
  db = disk.open();
  assert.deepEqual(db.search({ terms: ['周末'] }), empty);
  const original = entries[0];
  const id = original.body.id;
  assert.deepEqual(db.read({ ...key, id }), { status: 'expired', record: null });
  assert.equal(db.submit(original).status, 'stored');
  assert.deepEqual(db.read({ ...key, id }), { status: 'expired', record: null });
  db.submit(post('重新安排', 2, { id }));
  assert.throws(() => db.submit(original), conflict);
  assert.equal(db.read({ ...key, id }).status, 'active');
  db.submit(withdraw(2, '1'));
  assert.equal(db.read({ ...key, id: '1' }).status, 'withdrawn');
  t.mock.timers.tick(183 * 86_400_000);
  assert.deepEqual(db.read(key), { status: 'active', record: longTerm });
  const old = post('早已过期', 2, { expiresAt: now });
  assert.equal(db.submit(old).status, 'stored');
  assert.deepEqual(db.read(key), { status: 'expired', record: null });
  assert.deepEqual(db.search({ terms: ['过期'] }), empty);
  assert.deepEqual(db.search({ terms: ['长期'] }), empty);
});

test('an owner at capacity can retry, update and withdraw without taking a new slot', t => {
  const db = open(t);
  const { post, withdraw } = author();
  for (let i = 0; i < 256; i++) db.submit(post('公开', 1, { id: String(i) }));
  const extra = post('额外');
  assert.throws(() => db.submit(extra), { code: 'CAPACITY' });
  assert.deepEqual(db.read({ owner: extra.body.owner, id: extra.body.id }), { status: 'missing', record: null });
  assert.equal(db.submit(post('公开', 1, { id: '0' })).status, 'stored');
  assert.equal(db.submit(post('改版', 2, { id: '0' })).status, 'stored');
  const last = withdraw(3, '0');
  assert.equal(db.submit(last).status, 'withdrawn');
  assert.equal(db.submit(extra).status, 'stored');
  assert.equal(db.submit(last).status, 'withdrawn');
  assert.deepEqual(db.search({ terms: ['改版'] }), empty);
});

test('a failed commit rolls back the state, counters and index together', t => {
  const disk = diskFixture(t);
  const db = disk.open();
  const { key, post } = author();
  const first = post('京都');
  const next = post('大阪', 2);
  db.submit(first);
  const reader = new DatabaseSync(disk.path);
  try {
    // A shared reader allows BEGIN IMMEDIATE and writes, but blocks COMMIT.
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    assert.throws(() => db.submit(next), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  } finally {
    reader.close();
  }
  assert.deepEqual(db.read(key), { status: 'active', record: first });
  assert.deepEqual(db.search({ terms: ['大阪'] }), empty);
  assert.deepEqual(db.search({ terms: ['京都'] }).records, [first]);
  assert.equal(db.submit(next).status, 'stored');
  db.close();
  assert.deepEqual(disk.open().read(key), { status: 'active', record: next });
});

test('old expirations for other owners cannot starve an owner at the active limit', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = open(t);
  const earlier = author();
  const current = author();
  for (let i = 0; i < 10; i++) {
    db.submit(earlier.post('旧批次', 1, { id: String(i), expiresAt: now + 1 }));
  }
  for (let i = 0; i < 256; i++) {
    db.submit(current.post('即将失效', 1, { id: String(i), expiresAt: now + 2 }));
  }
  t.mock.timers.tick(2);
  // No intervening read or other user's write may be needed to make progress.
  const replacement = current.post('今天');
  assert.equal(db.submit(replacement).status, 'stored');
  assert.deepEqual(db.read(current.key), { status: 'active', record: replacement });
  assert.deepEqual(db.search({ terms: ['失效'] }), empty);
});
