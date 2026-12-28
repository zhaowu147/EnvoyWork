import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId, toHead, verifyHead } from '../../core/index.mjs';
import { author, diskFixture, open } from './helpers.mjs';

const pair = pairId('https://west.example', 'https://east.example');
const other = pairId('https://west.example', 'https://north.example');
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const conflict = { code: 'CONFLICT' };
const suspended = { status: 'conflict', record: null };

function states(db, after = 0, limit = 32) {
  return db.changes({ lane: 'state', after, limit });
}

function withdrawals(db, after = 0) {
  return db.changes({ lane: 'withdraw', after, limit: 32 });
}

test('submission, incoming records and heads must carry the intended group', t => {
  const local = open(t, pair);
  const single = open(t);
  assert.equal(single.changes, undefined);
  assert.equal(single.merge, undefined);
  const { post, key } = author();
  const unbound = post('普通');
  const bound = post('本站', 1, { pair });
  const foreign = post('别组', 1, { pair: other });
  single.submit(unbound);
  local.submit(bound);
  assert.throws(() => single.submit(bound), invalid);
  for (const record of [unbound, foreign, { ...bound, body: { ...bound.body, version: 900 } }]) {
    assert.throws(() => local.submit(record), invalid);
    assert.throws(() => local.merge({ record }), invalid);
  }
  const foreignExpired = post('跨组', 4, { pair: other, expiresAt: 1 });
  assert.throws(() => local.merge({ expired: toHead(foreignExpired) }), invalid);
  assert.deepEqual(local.read(key).record, bound);
  assert.deepEqual(single.read(key).record, unbound);
});

test('a compact snapshot skips superseded versions, local edits still require the next version', t => {
  const a = open(t, pair);
  const b = open(t, pair);
  const { key, post, withdraw } = author('inn', pair);
  const first = post('京都');
  const third = post('大阪', 3);
  a.submit(first);
  b.submit(first);
  assert.throws(() => b.submit(third), conflict);
  a.submit(post('奈良', 2));
  a.submit(third);
  const page = states(a);
  assert.deepEqual(page.items, [{ record: third }]);
  assert.equal(page.next, 3);
  assert.equal(page.more, false);
  b.merge(page.items[0]);
  const settled = states(b);
  b.merge(page.items[0]);
  b.merge({ record: first });
  assert.deepEqual(states(b), settled);
  assert.deepEqual(b.read(key), { status: 'active', record: third });
  assert.deepEqual(b.search({ terms: ['京都'] }).records, []);
  assert.deepEqual(b.search({ terms: ['大阪'] }).records, [third]);
  const last = withdraw(4);
  b.submit(last);
  assert.deepEqual(states(b).items, []);
  assert.deepEqual(withdrawals(b).items, [{ record: last }]);
  assert.equal(withdrawals(b).next, 1);
  a.merge(withdrawals(b).items[0]);
  assert.deepEqual(a.read(key), { status: 'withdrawn', record: last });
  assert.deepEqual(states(a, page.next).items, []);
});

test('withdrawal is terminal even if it arrives before a post or behind a higher publication', t => {
  const { key, post, withdraw } = author('inn', pair);
  const lost = withdraw(2);
  const higher = post('更高版本', 17);
  for (const first of [true, false]) {
    const db = open(t, pair);
    if (first) db.merge({ record: higher });
    db.merge({ record: lost });
    db.merge({ record: higher });
    db.merge({ record: lost });
    assert.deepEqual(db.read(key), { status: 'withdrawn', record: lost });
    assert.deepEqual(db.search({ terms: ['更高'] }).records, []);
    assert.equal(withdrawals(db).next, 1);
    assert.throws(() => db.submit(post('试图复活', 3)), conflict);
    const otherWithdrawal = withdraw(18);
    db.merge({ record: otherWithdrawal });
    db.merge({ record: lost });
    assert.deepEqual(db.read(key).record, otherWithdrawal);
    assert.deepEqual(withdrawals(db, 1).items, [{ record: otherWithdrawal }]);
    assert.equal(withdrawals(db).next, 2);
  }
});

test('an actual signed fork persists without text and propagates independently after restart', t => {
  const disk = diskFixture(t, pair);
  const a = disk.open();
  const b = disk.open(disk.peer);
  const { key, post } = author('fork', pair);
  const east = post('京都民宿', 1, { keywords: ['民泊運営'] });
  const west = post('大阪民宿', 1, { keywords: ['民泊運営'] });
  a.submit(east);
  assert.throws(() => a.submit(west), conflict);
  assert.deepEqual(a.read(key), suspended);
  a.close();
  const reopened = disk.open();
  const [item] = states(reopened).items;
  assert.deepEqual(Object.keys(item), ['conflict']);
  assert.deepEqual(new Set(item.conflict.map(verifyHead)), new Set([toHead(east), toHead(west)]));
  assert(!JSON.stringify(item).includes('民宿'));
  b.merge(item);
  b.merge({ record: east });
  b.merge({ record: west });
  b.merge(item);
  assert.equal(states(b).next, 1);
  assert.deepEqual(b.read(key), suspended);
  assert.deepEqual(b.search({ terms: ['民泊'] }).records, []);
  b.close();
  const resumed = disk.open(disk.peer);
  assert.deepEqual(states(resumed).items, [item]);
  const resolved = post('奈良', 2);
  resumed.submit(resolved);
  reopened.merge(states(resumed).items[0]);
  reopened.merge(item);
  assert.deepEqual(reopened.read(key), { status: 'active', record: resolved });
});

test('an independent publication conflict can be learned from raw records, then withdrawn', t => {
  const db = open(t, pair);
  const { post, withdraw, key } = author('a', pair);
  db.merge({ record: post('第一份', 8) });
  db.merge({ record: post('第二份', 8) });
  assert.deepEqual(db.read(key), suspended);
  assert.equal(states(db).items[0].conflict.length, 2);
  db.merge({ record: withdraw(3) });
  assert.equal(db.read(key).status, 'withdrawn');
  assert.deepEqual(states(db).items, []);
});

test('expired publications never leak text, even beyond the sweep and after restart', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const disk = diskFixture(t, pair);
  const a = disk.open();
  const b = disk.open(disk.peer);
  const { key, post } = author('inn', pair);
  const original = post('长期', 1);
  b.submit(original);
  const old = post('已到期', 2, { expiresAt: now + 1 });
  a.merge({ record: old });
  for (let i = 0; i < 24; i++) a.submit(post('不再传播', 1, { id: String(i), expiresAt: now + 1 }));
  const before = states(a);
  assert.equal(before.items.length, 25);
  t.mock.timers.tick(1);
  const after = states(a);
  assert.equal(after.items.length, 25);
  for (const item of after.items) {
    assert.deepEqual(Object.keys(item), ['expired']);
    assert.equal(verifyHead(item.expired).expiresAt, now + 1);
  }
  assert(!JSON.stringify(after).includes('不再传播'));
  assert(states(a, before.next).items.length > 0);
  const expired = { expired: toHead(old) };
  b.merge(expired);
  b.merge({ record: old });
  b.merge({ record: original });
  b.close();
  const resumed = disk.open(disk.peer);
  assert.deepEqual(resumed.read(key), { status: 'expired', record: null });
  assert.deepEqual(states(resumed).items, [expired]);
  assert.deepEqual(resumed.search({ terms: ['长期'] }).records, []);
  resumed.merge({ record: post('同版异文', 2) });
  assert.deepEqual(resumed.read(key), suspended);
  assert.equal(states(resumed).items[0].conflict.length, 2);
});

test('fake evidence, extra keys, duplicate heads and mismatched identities cannot suppress a post', t => {
  const db = open(t, pair);
  const { key, post, withdraw } = author('a', pair);
  const original = post('京都');
  db.submit(original);
  const initial = states(db);
  const head = toHead(original);
  const next = toHead(post('新版', 2, { expiresAt: 1 }));
  const wrongId = toHead(post('其他', 1, { id: 'b' }));
  const wrongOwner = toHead(author('a', pair).post('其他'));
  const wrongGroup = toHead(post('其他', 1, { pair: other }));
  const future = toHead(post('将来', 2, { expiresAt: Date.now() + 60_000 }));
  for (const item of [
    null, {}, { record: original, private: 'not allowed' }, { record: original, expired: next },
    { expired: head }, { expired: future }, { expired: toHead(withdraw(2)) },
    { expired: { ...next, version: 88 } }, { record: { ...withdraw(2), signature: original.signature } },
    { conflict: [head] }, { conflict: [head, head] }, { conflict: [head, wrongId] },
    { conflict: [head, wrongOwner] }, { conflict: [head, next] }, { conflict: [head, wrongGroup] },
    { conflict: [head, { ...head, digest: next.digest }] }, { conflict: [head, toHead(withdraw(1))] },
  ]) assert.throws(() => db.merge(item), invalid);
  assert.deepEqual(states(db), initial);
  assert.deepEqual(db.read(key), { status: 'active', record: original });
});

test('keyset sync keeps a changed post visible after its previous position was passed', t => {
  const a = open(t, pair);
  const b = open(t, pair);
  const { post, withdraw } = author('page', pair);
  for (let i = 0; i < 70; i++) a.submit(post('京都', 1, { id: String(i) }));
  const first = states(a);
  assert.equal(first.items.length, 32);
  assert.equal(first.more, true);
  for (const item of first.items) b.merge(item);
  a.submit(post('大阪', 2, { id: '0' }));
  a.submit(withdraw(2, '45'));
  let cursor = first.next;
  let count = 0;
  while (true) {
    const page = states(a, cursor, 7);
    assert.ok(page.items.length <= 7 && page.next > cursor);
    for (const item of page.items) b.merge(item);
    cursor = page.next;
    count++;
    assert.ok(count <= 6);
    if (!page.more) break;
  }
  for (const item of withdrawals(a).items) b.merge(item);
  assert.equal(b.search({ terms: ['大阪'] }).records[0].body.id, '0');
  assert.equal(withdrawals(b).items[0].record.body.id, '45');
  assert.deepEqual(states(a, cursor), { epoch: first.epoch, lane: 'state', next: cursor, more: false, items: [] });
});

test('quota pressure stops ordinary growth but never blocks an existing withdrawal', t => {
  const db = open(t, pair);
  const { post, withdraw } = author('inn', pair);
  for (let i = 0; i < 256; i++) db.merge({ record: post('满额', 4, { id: String(i) }) });
  const extra = { record: post('额外', 3) };
  assert.throws(() => db.merge(extra), { code: 'CAPACITY' });
  db.merge({ record: withdraw(2, '0') });
  db.merge(extra);
  assert.deepEqual(withdrawals(db).items, [{ record: withdraw(2, '0') }]);
  assert.deepEqual(db.search({ terms: ['额外'] }).records, [extra.record]);
});

test('a blocked commit never advances a change index or leaks an uncommitted update', t => {
  const disk = diskFixture(t, pair);
  const db = disk.open();
  const { post, withdraw, key } = author('inn', pair);
  const live = post('京都');
  const removal = { record: withdraw(2) };
  db.submit(live);
  const prior = states(db);
  const reader = new DatabaseSync(disk.path);
  try {
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    assert.throws(() => db.merge(removal), { code: 'UNAVAILABLE' });
  } finally {
    reader.close();
  }
  assert.deepEqual(states(db), prior);
  assert.deepEqual(withdrawals(db).items, []);
  assert.deepEqual(db.read(key).record, live);
  db.merge(removal);
  assert.deepEqual(withdrawals(db).items, [removal]);
});

test('directly imported expired heads remain exportable after restart and clock rollback', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const disk = diskFixture(t, pair);
  const { post } = author('clock', pair);
  const a = disk.open();
  const ended = post('到期', 1, { expiresAt: now - 1 });
  const imported = post('另一条', 5, { id: 'next', expiresAt: now - 1 });
  a.submit(ended);
  a.merge({ expired: toHead(imported) });
  const expected = states(a);
  a.close();
  t.mock.timers.setTime(now - 5000);
  assert.deepEqual(states(disk.open()), expected);
});

test('a damaged stored proof cannot circulate or be acknowledged by replay', t => {
  const disk = diskFixture(t, pair);
  const db = disk.open();
  const { post } = author('expired', pair);
  const original = post('不能传播的正文', 3, { expiresAt: 1 });
  const proof = { expired: toHead(original) };
  db.merge(proof);
  const writer = new DatabaseSync(disk.path);
  try {
    const stored = writer.prepare(`SELECT payload,proof FROM entries
      JOIN snapshots USING(slot)`).get();
    assert.equal(stored.payload, null);
    assert.deepEqual(JSON.parse(stored.proof), proof);
    const invalid = { expired: { ...proof.expired, version: 5 } };
    writer.prepare('UPDATE snapshots SET proof=?').run(JSON.stringify(invalid));
  } finally {
    writer.close();
  }
  assert.throws(() => states(db), { code: 'UNAVAILABLE' });
  assert.throws(() => db.merge(proof), { code: 'UNAVAILABLE' });
  assert.deepEqual(db.progress('state'), { epoch: null, after: 0 });
});

test('an interrupted batch can be replayed from the last completed checkpoint', t => {
  const disk = diskFixture(t, pair);
  const source = disk.open();
  let receiver = disk.open(disk.peer);
  const { post } = author('first', pair);
  source.submit(post('第一条'));
  source.submit(post('第二条', 1, { id: 'second' }));
  const page = states(source);
  receiver.merge(page.items[0]);
  const corrupt = structuredClone(page.items[1]);
  corrupt.record.body.text = '改字';
  assert.throws(() => receiver.merge(corrupt), invalid);
  receiver.close();
  receiver = disk.open(disk.peer);
  assert.deepEqual(receiver.progress('state'), { epoch: null, after: 0 });
  for (const item of page.items) receiver.merge(item);
  receiver.checkpoint({ lane: 'state', epoch: page.epoch, after: page.next });
  const local = states(receiver);
  assert.equal(local.next, 2);
  assert.deepEqual(local.items, page.items);
  assert.deepEqual(receiver.progress('state'), { epoch: page.epoch, after: 2 });
});
