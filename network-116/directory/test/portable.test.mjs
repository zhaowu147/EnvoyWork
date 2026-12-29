import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { portableHead, signPortable, verifyPortableItem } from '../../core/portable.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { openPortableIndex } from '../portable.mjs';
import { diskFixture } from './helpers.mjs';

const node = 'http://127.0.0.1:21901';
const peer = 'http://127.0.0.1:21902';
const state = { lane: 'state', after: 0, limit: 32 };
const withdraw = { ...state, lane: 'withdraw' };
const conflict = { code: 'CONFLICT' };
const invalid = { code: 'INVALID_RECORD' };
const rejected = { code: 'INVALID_INPUT' };
const terms = { terms: ['guide'] };
const empty = { records: [], cursor: null };

function open(t, path = ':memory:', options = {}) {
  const db = openPortableIndex({ path, ...options });
  t.after(() => db.close());
  return db;
}

function author() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'one' };
  return {
    key,
    post(version, text = 'guide', fields = {}) {
      return signPortable({
        ...key, action: 'publish', portable: 1, audience: 'public', contact: false,
        version, text, keywords: [], expiresAt: null, ...fields,
      }, privateKey);
    },
    remove(version, id = key.id) {
      return signPortable({ owner, id, version, action: 'withdraw', portable: 1 }, privateKey);
    },
  };
}

test('a new carrier accepts a higher signed version directly and rejects stale submissions only', t => {
  const db = open(t);
  const a = author();
  const b = author();
  const first = a.post(7, 'Local Guide', { keywords: ['宿泊'] });
  const receipt = { status: 'stored', ...a.key, version: 7 };
  assert.deepEqual(db.read(a.key), { status: 'missing', record: null });
  assert.deepEqual(db.submit(first), receipt);
  const body = Object.fromEntries(Object.entries(first.body).reverse());
  assert.deepEqual(db.submit({ body, signature: first.signature }), receipt);
  assert.deepEqual(db.search({ terms: ['guide', '宿泊'] }), { records: [first], cursor: null });
  assert.throws(() => db.submit(a.post(6)), conflict);
  db.merge({ record: a.post(6) });
  db.merge({ record: first });
  assert.equal(db.changes(state).next, 1);
  const other = b.post(9, 'independent');
  db.submit(other);
  const newer = a.post(19, 'updated');
  db.submit(newer);
  assert.deepEqual(db.read(a.key), { status: 'active', record: newer });
  assert.deepEqual(db.read(b.key), { status: 'active', record: other });
  assert.deepEqual(db.search(terms), empty);
  assert.equal(db.usage().retained, 2);
  assert.throws(() => db.search({
    mode: 'people', requestId: newPeopleRequest(db.peopleEpoch), must: [['guide']],
  }), rejected);
  assert.throws(() => db.read({ ...a.key, pair: pairId(node, peer) }), rejected);
});

test('a conflicting submission commits two heads before refusing, survives restart and resolves across carriers', t => {
  const disk = diskFixture(t);
  let db = open(t, disk.path);
  const other = open(t);
  const a = author();
  const first = a.post(7, 'first guide');
  const second = a.post(7, 'second guide');
  db.submit(first);
  assert.throws(() => db.submit(second), conflict);
  db.close();
  db = open(t, disk.path, { existing: true });
  const page = db.changes(state);
  assert.equal(page.next, 2);
  assert.deepEqual(page.items, [{ conflict: [portableHead(second), portableHead(first)] }]);
  other.merge(verifyPortableItem(page.items[0], 'state'));
  for (const index of [db, other]) {
    for (const post of [first, second]) assert.throws(() => index.submit(post), conflict);
    index.merge({ conflict: page.items[0].conflict.toReversed() });
    assert.deepEqual(index.search(terms), empty);
    assert.deepEqual(index.read(a.key), { status: 'conflict', record: null });
    assert.equal(index.usage().active, 0);
  }
  const latest = a.post(12, 'resolved guide');
  other.submit(latest);
  db.merge(other.changes(state).items[0]);
  db.merge(page.items[0]);
  assert.deepEqual(db.search(terms).records, [latest]);
  assert.equal(db.changes(state).next, 3);
  assert.equal(db.usage().retained, 1);
});

test('a withdrawal wins in both orders, including against a higher publication and later replicas', t => {
  const { path } = diskFixture(t);
  let db = open(t, path);
  const a = author();
  const old = a.post(100);
  const gone = a.remove(2);
  const replacement = a.remove(5);
  db.submit(old);
  const receipt = { status: 'withdrawn', ...a.key, version: 2 };
  assert.deepEqual(db.submit(gone), receipt);
  assert.deepEqual(db.submit(gone), receipt);
  const other = open(t);
  other.submit(gone);
  other.merge({ record: old });
  other.submit(replacement);
  db.merge(other.changes(withdraw).items[0]);
  db.close();
  db = open(t, path, { existing: true });
  for (const index of [db, other]) {
    assert.throws(() => index.submit(gone), conflict);
    assert.throws(() => index.submit(a.post(Number.MAX_SAFE_INTEGER)), conflict);
    index.merge({ record: gone });
    index.merge({ record: old });
    index.merge({ conflict: [portableHead(old), portableHead(a.post(100, 'fork'))] });
    assert.deepEqual(index.read(a.key), { status: 'withdrawn', record: replacement });
    assert.deepEqual(index.search(terms), empty);
    assert.deepEqual(index.changes(state).items, []);
    assert.equal(index.changes(withdraw).next, 2);
    assert.deepEqual(index.changes(withdraw).items, [{ record: replacement }]);
    assert.equal(index.usage().active, 0);
    assert.equal(index.usage().retained, 1);
  }
});

test('expiry exports only evidence and keeps its clock floor across restart, including an unswept backlog', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { path } = diskFixture(t);
  let db = open(t, path);
  const other = open(t);
  const a = author();
  const post = a.post(3, 'guide', { expiresAt: now + 1 });
  db.submit(post);
  for (let n = 0; n < 10; n++) db.submit(a.post(1, 'guide', { expiresAt: now + 1, id: 'n' + n }));
  assert.throws(() => other.merge({ expired: portableHead(post) }), invalid);
  t.mock.timers.tick(1);
  const page = db.changes(state);
  assert.equal(page.items.length, 11);
  assert.equal(db.usage().active, 3);
  assert.ok(page.items.every(item => verifyPortableItem(item, 'state').expired));
  assert.throws(() => other.merge({ record: post }), invalid);
  other.merge({ expired: portableHead(post) });
  db.close();
  t.mock.timers.setTime(now - 5000);
  db = open(t, path, { existing: true });
  for (const index of [db, other]) {
    assert.deepEqual(index.read(a.key), { status: 'expired', record: null });
    assert.deepEqual(index.search(terms), empty);
    assert.throws(() => index.submit(a.post(2)), conflict);
    assert.throws(() => index.submit(a.post(3, 'other')), conflict);
    assert.equal(index.read(a.key).status, 'conflict');
    index.submit(a.post(9, 'guide'));
    assert.equal(index.read(a.key).status, 'active');
  }
});

test('invalid, foreign and mixed-domain evidence cannot replace or suppress a portable record', t => {
  const index = open(t);
  const a = author();
  const active = a.post(4);
  index.submit(active);
  const { owner, privateKey } = createOwner();
  const body = { owner, id: 'one', action: 'withdraw', version: 1 };
  const single = signPost(body, privateKey);
  const paired = signPost({ ...body, pair: pairId(node, peer) }, privateKey);
  const forged = { ...a.remove(1), signature: single.signature };
  let accessed = false;
  for (const record of [single, paired, forged, { body: active.body, signature: paired.signature },
    { ...active, body: { ...active.body, contact: true } }, { ...active, pair: 'wrong' },
    { get body() { accessed = true; return active.body; } },
  ]) {
    assert.throws(() => index.submit(record), invalid);
    assert.throws(() => index.merge({ record }), invalid);
  }
  assert.equal(accessed, false);
  for (const item of [
    { conflict: [portableHead(active), toHead(paired)] },
    { conflict: [portableHead(active), portableHead(active)] },
    { conflict: [portableHead(active), portableHead(author().post(4))] },
    { expired: toHead(paired) }, { record: active, extra: true },
  ]) assert.throws(() => index.merge(item), invalid);
  assert.deepEqual(index.read(a.key), { status: 'active', record: active });
  assert.equal(index.changes(state).next, 1);
  assert.equal(index.usage().retained, 1);
  const legacy = diskFixture(t).open();
  const mesh = openMeshIndex({ path: ':memory:' });
  t.after(() => mesh.close());
  assert.throws(() => legacy.submit(active), invalid);
  assert.throws(() => mesh.merge({ record: active }), invalid);
});

test('a portable withdrawal cannot touch the same author and ID in a legacy directory', t => {
  const disk = diskFixture(t);
  const legacy = disk.open();
  const db = open(t, disk.peer);
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'sample' };
  const body = {
    ...key, action: 'publish', audience: 'public', contact: false, version: 1,
    text: 'guide', keywords: [], expiresAt: null,
  };
  const old = signPost(body, privateKey);
  legacy.submit(old);
  assert.deepEqual(db.search(terms), empty);
  db.submit(signPortable({ ...body, portable: 1, version: 7 }, privateKey));
  db.submit(signPortable({ ...key, action: 'withdraw', portable: 1, version: 3 }, privateKey));
  assert.equal(db.read(key).status, 'withdrawn');
  assert.deepEqual(legacy.read(key), { status: 'active', record: old });
  assert.deepEqual(legacy.search(terms).records, [old]);
});

test('a directly received expired version supersedes old text and retries without reissuing evidence', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const disk = diskFixture(t);
  let db = open(t, disk.path);
  const a = author();
  const expired = a.post(7, 'guide', { expiresAt: now });
  db.submit(a.post(2));
  const receipt = db.submit(expired);
  assert.deepEqual(db.changes(state).items, [{ expired: portableHead(expired) }]);
  db.close();
  t.mock.timers.setTime(now - 1);
  db = open(t, disk.path, { existing: true });
  assert.deepEqual(db.submit(expired), receipt);
  db.merge({ record: a.post(5) });
  assert.equal(db.changes(state).next, 2);
  assert.deepEqual(db.read(a.key), { status: 'expired', record: null });
  assert.deepEqual(db.search(terms), empty);
});

test('an interrupted page preserves the verified prefix and advances only on complete replay', t => {
  const { path } = diskFixture(t);
  let db = open(t, path);
  const a = author();
  const items = [a.post(5), a.post(9), a.post(7), a.post(2, 'extra', { id: 'two' })].map(record => ({ record }));
  const checkpoint = { lane: 'state', epoch: 'p11_' + 'a'.repeat(87), after: 71 };
  const bad = structuredClone(items);
  bad[2].record.body.text = 'modified';
  assert.throws(() => db.mergeBatch(node, bad, 'state', checkpoint), invalid);
  db.close();
  db = open(t, path);
  assert.deepEqual(db.progress(node, 'state'), { epoch: null, after: 0 });
  assert.equal(db.changes(state).next, 2);
  assert.deepEqual(db.read(a.key).record, items[1].record);
  db.mergeBatch(node, items, 'state', checkpoint);
  db.mergeBatch(node, items, 'state', checkpoint);
  assert.throws(() => db.mergeBatch(node, items, 'withdraw'), invalid);
  assert.throws(() => db.mergeBatch(node, [...items, items[0]], 'state'), rejected);
  db.close();
  db = open(t, path, { existing: true });
  assert.deepEqual(db.progress(node, 'state'), { epoch: checkpoint.epoch, after: 71 });
  assert.deepEqual(db.progress(peer, 'state'), { epoch: null, after: 0 });
  assert.deepEqual(db.progress(node, 'withdraw'), { epoch: null, after: 0 });
  assert.equal(db.usage().active, 2);
  assert.equal(db.changes(state).next, 3);
});

test('real commit failure preserves visibility and position until a signed retry succeeds', t => {
  const { path } = diskFixture(t);
  const db = open(t, path);
  const a = author();
  const active = a.post(8);
  db.submit(active);
  const remove = a.remove(1);
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN; SELECT * FROM catalog');
    assert.throws(() => db.submit(remove), { code: 'UNAVAILABLE' });
  } finally { reader.close(); }
  assert.deepEqual(db.read(a.key).record, active);
  assert.equal(db.changes(withdraw).next, 0);
  assert.equal(db.submit(remove).status, 'withdrawn');
  assert.equal(db.changes(withdraw).next, 1);
});

test('pagination rechecks edits and withdrawals, and a cursor cannot move between indexes', t => {
  const db = open(t);
  const other = open(t);
  const a = author();
  for (const id of ['one', 'two', 'three', 'four']) db.submit(a.post(4, 'guide', { id }));
  const first = db.search({ ...terms, limit: 1 });
  assert.ok(first.cursor);
  const rest = db.search({ ...terms, cursor: first.cursor });
  assert.equal(rest.records.length, 3);
  db.submit(a.remove(1, rest.records[0].body.id));
  db.submit(a.post(6, 'revised guide', { id: rest.records[1].body.id }));
  assert.deepEqual(db.search({ ...terms, cursor: first.cursor }), { records: [rest.records[2]], cursor: null });
  assert.throws(() => other.search({ ...terms, cursor: first.cursor }), rejected);
});

test('an owner at the active limit can still withdraw and free a slot without deleting evidence', t => {
  const db = open(t, ':memory:', { storeGuard: true });
  const a = author();
  for (let i = 0; i < 256; i++) db.submit(a.post(5, 'guide', { id: String(i) }));
  const extra = a.post(9);
  assert.throws(() => db.submit(extra), { code: 'CAPACITY' });
  assert.throws(() => db.merge({ record: extra }), { code: 'CAPACITY' });
  const early = a.remove(1, 'unseen');
  db.submit(early);
  db.submit(a.remove(3, '0'));
  db.submit(extra);
  assert.equal(db.usage().active, 256);
  assert.equal(db.usage().retained, 258);
  assert.equal(db.changes(withdraw).items.length, 2);
  assert.deepEqual(db.changes(withdraw).items[0], { record: early });
});
