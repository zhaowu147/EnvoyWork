import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { signPortable } from '../../core/portable.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { openPortableIndex } from '../portable.mjs';
import { checkNewId } from '../storage.mjs';
import { diskFixture } from './helpers.mjs';

const node = 'http://127.0.0.1:21901';
const peer = 'http://127.0.0.1:21902';
const pair = pairId(node, peer);
const state = { lane: 'state', after: 0, limit: 1 };
const unavailable = { code: 'UNAVAILABLE', message: 'UNAVAILABLE' };
const invalid = { code: 'INVALID_RECORD' };

function open(t, path, options = {}) {
  const db = openPortableIndex({ path, ...options });
  t.after(() => db.close());
  return db;
}

test('portable files have their own marker, two-column post key and private mode', t => {
  const { path } = diskFixture(t);
  assert.throws(() => openPortableIndex({ path, existing: true }), unavailable);
  for (const options of [{ pair }, { witness: {} }, { existing: 1 }, { sessionLimit: 1 }, { storeGuard: null }]) {
    assert.throws(() => openPortableIndex({ path, ...options }), { code: 'INVALID_INPUT' });
  }
  assert.equal(existsSync(path), false);
  const db = open(t, path, { sessionLimit: 8192, storeGuard: true });
  assert.equal(db.usage().sessionLimit, 8192);
  db.close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const file = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(file.prepare('PRAGMA user_version').get().user_version, 11);
    const ddl = file.prepare("SELECT sql FROM sqlite_schema WHERE name='entries'").get().sql;
    assert.match(ddl, /UNIQUE\(owner,id\)/);
    assert.doesNotMatch(ddl, /pair/);
  } finally { file.close(); }
  chmodSync(path, 0o640);
  assert.throws(() => openPortableIndex({ path }), unavailable);
  chmodSync(path, 0o600);
  open(t, path, { existing: true });
});

test('legacy files and portable files reject one another without changing format or identity', t => {
  const witness = { node: 'http://127.0.0.1:21903', stamp: 'A'.repeat(22) };
  for (const legacy of [
    path => openDirectory({ path }),
    path => openDirectory({ path, pair }),
    path => openDirectory({ path, pair, witness }),
    path => openMeshIndex({ path }),
  ]) {
    const disk = diskFixture(t);
    const original = legacy(disk.peer);
    const originalKey = original.key;
    original.close();
    const portable = open(t, disk.path);
    const key = portable.key;
    portable.close();
    assert.ok(key && key !== originalKey);
    assert.throws(() => openPortableIndex({ path: disk.peer }), unavailable);
    assert.throws(() => legacy(disk.path), unavailable);
    const reopened = legacy(disk.peer);
    try { assert.ok(reopened.key === originalKey); }
    finally { reopened.close(); }
    assert.ok(open(t, disk.path).key === key);
  }
});

test('card signing binds the live index epoch, null peer and null mailbox to the persistent node key', t => {
  const { path } = diskFixture(t);
  const index = open(t, path);
  const at = Date.now();
  const card = {
    v: 1, node, key: index.key, at, until: at + 300_000, epoch: index.peopleEpoch,
    mailKey: null, peer: null, neighbors: [peer],
  };
  const generation = index.changes(state).epoch;
  assert.ok(Object.isFrozen(index) && !('privateKey' in index) && !('applyReplica' in index));
  assert.deepEqual(verifyCard(index.signCard(card), node, at), card);
  for (const extra of [{ peer }, { mailKey: createOwner().owner }, { key: createOwner().owner }]) {
    assert.throws(() => index.signCard({ ...card, ...extra }), invalid);
  }
  index.close();
  assert.throws(() => index.signCard(card), unavailable);
  const again = open(t, path, { existing: true });
  assert.ok(again.key === card.key && again.peopleEpoch !== card.epoch);
  assert.ok(again.changes(state).epoch === generation);
  assert.throws(() => again.signCard(card), invalid);
  assert.ok(verifyCard(again.signCard({ ...card, epoch: again.peopleEpoch }), node, at).key === card.key);
});

test('a different signature domain in a damaged file cannot be read, searched or relayed', t => {
  const { path } = diskFixture(t);
  const db = open(t, path);
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'sample' };
  const body = {
    ...key, action: 'publish', audience: 'public', contact: false, version: 1,
    text: 'sample', keywords: [], expiresAt: null,
  };
  const record = signPortable({ ...body, portable: 1 }, privateKey);
  db.submit(record);
  db.close();
  const writer = new DatabaseSync(path);
  try {
    // Even a matching digest and valid legacy signature cannot change the domain.
    const legacy = signPost(body, privateKey);
    const digest = createHash('sha256').update(JSON.stringify(legacy.body)).digest();
    writer.prepare('UPDATE entries SET payload=?, digest=?').run(JSON.stringify(legacy), digest);
  } finally { writer.close(); }
  const damaged = open(t, path, { existing: true });
  for (const read of [
    () => damaged.read(key), () => damaged.search({ terms: ['sample'] }),
    () => damaged.changes(state), () => damaged.submit(record),
  ]) assert.throws(read, unavailable);
});

test('only first-seen withdrawals can use the final 8,192 retained slots', () => {
  const full = { code: 'CAPACITY' };
  for (const state of ['active', 'expired', 'conflict']) {
    checkNewId(999_999, state);
    assert.throws(() => checkNewId(1_000_000, state), full);
  }
  checkNewId(1_000_000, 'withdrawn');
  checkNewId(1_008_191, 'withdrawn');
  assert.throws(() => checkNewId(1_008_192, 'withdrawn'), full);
});
