// Fresh temporary files only. Binding must upgrade a verified pair in one
// commit, lock out a previously opened writer and survive restart. Bad input
// or a failed upgrade must never initialize a new identity or replace a pin.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { pairId } from '../../core/index.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author, diskFixture } from './helpers.mjs';

const a = 'http://127.0.0.1:12001';
const b = 'http://127.0.0.1:12002';
const pair = pairId(a, b);
const other = pairId(a, 'http://127.0.0.1:12004');
const node = 'http://127.0.0.1:12003';
const pin = () => ({ node, stamp: randomBytes(16).toString('base64url') });
const invalid = { code: 'INVALID_INPUT' };
const unavailable = { code: 'UNAVAILABLE' };
const page = lane => ({ lane, after: 0, limit: 32 });
const version = path => readFileSync(path).readUInt32BE(60);

test('only a paired directory accepts a complete plain, canonical, detached witness pin', t => {
  const { path } = diskFixture(t);
  const witness = pin();
  let called = false;
  for (const bad of [
    null, undefined, {}, [], { node }, { stamp: witness.stamp }, { ...witness, extra: 1 },
    { ...witness, node: node + '/' }, { ...witness, node: 'http://example.invalid' },
    { ...witness, stamp: witness.stamp.slice(0, -1) + 'B' },
    { ...witness, stamp: witness.stamp + '==' }, new Proxy(witness, {}),
    { node, get stamp() { called = true; return witness.stamp; } },
  ]) assert.throws(() => openDirectory({ path, pair, witness: bad }), invalid);
  assert.ok(!called);
  assert.throws(() => openDirectory({ path, witness }), invalid);
  assert.throws(() => openMeshIndex({ path, witness }), invalid);
  assert.ok(!existsSync(path));
  const original = { ...witness };
  const db = openDirectory({ path, pair, witness });
  try {
    Object.assign(witness, pin(), { node: a });
    assert.ok(Object.isFrozen(db.witness) && isDeepStrictEqual(db.witness, original));
    assert.throws(() => { db.witness = witness; }, TypeError);
    assert.throws(() => { db.witness.stamp = witness.stamp; }, TypeError);
  } finally {
    db.close();
  }
  assert.equal(version(path), 7);
  assert.throws(() => openDirectory({ path, pair }), unavailable);
  openDirectory({ path, pair, witness: original, existing: true }).close();
});

test('binding preserves legacy signatures, terminal proofs, source progress and both feed epochs', t => {
  const { path, open } = diskFixture(t, pair);
  const witness = pin();
  const legacy = open();
  const person = author('active', pair);
  const post = person.post('合成');
  legacy.submit(post);
  legacy.submit(person.post('已到期', 1, { id: 'expired', expiresAt: 1 }));
  legacy.submit(person.post('旧文', 1, { id: 'ended' }));
  legacy.submit(person.withdraw(2, 'ended'));
  legacy.submit(person.post('原文', 1, { id: 'conflict' }));
  assert.throws(() => legacy.submit(person.post('异文', 1, { id: 'conflict' })), { code: 'CONFLICT' });
  const lanes = ['state', 'withdraw'];
  const before = lanes.map((lane, i) => {
    legacy.checkpoint({ lane, epoch: randomBytes(18).toString('base64url'), after: 10 + i });
    return [legacy.changes(page(lane)), legacy.progress(lane)];
  });
  assert.equal(version(path), 3);
  const config = { pair, witness };
  const upgraded = open(path, config);
  assert.equal(version(path), 7);
  // This old connection predates the pin. Schema changes invalidate it.
  assert.throws(() => legacy.submit(person.post('迟到', 2)), unavailable);
  legacy.close();
  upgraded.close();
  const sealed = readFileSync(path);
  for (const options of [
    {}, { pair }, { pair, existing: true }, { pair: other, witness },
    { pair, witness: pin() }, { pair, witness: { ...witness, node: a } },
  ]) assert.throws(() => open(path, options), unavailable);
  assert.ok(sealed.equals(readFileSync(path)));
  const reopened = open(path, { ...config, existing: true });
  assert.ok(isDeepStrictEqual(reopened.read(person.key).record, post));
  for (const id of ['expired', 'ended', 'conflict']) {
    assert.equal(reopened.read({ ...person.key, id }).status, id === 'ended' ? 'withdrawn' : id);
  }
  for (const [i, lane] of lanes.entries()) {
    assert.ok(isDeepStrictEqual([reopened.changes(page(lane)), reopened.progress(lane)], before[i]));
  }
});

test('a failed upgrade rolls back the binding and marker, with no conversion of foreign stores', t => {
  const { path, peer, open } = diskFixture(t, pair);
  const witness = pin();
  open().close();
  const pristine = readFileSync(path);
  assert.throws(() => open(path, { pair: other, witness }), unavailable);
  assert.ok(pristine.equals(readFileSync(path)));
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    assert.throws(() => open(path, { pair, witness }), unavailable);
  } finally {
    reader.close();
  }
  assert.equal(version(path), 3);
  open().close();
  open(path, { pair, witness, existing: true }).close();
  assert.equal(version(path), 7);
  openMeshIndex({ path: peer }).close();
  assert.throws(() => open(peer, { pair, witness }), unavailable);
  assert.equal(version(peer), 6);
  assert.throws(() => openMeshIndex({ path }), unavailable);
});

test('loss of durable pin or format marker fails closed during service and after restart', t => {
  for (const damage of ['DELETE FROM witness', 'PRAGMA user_version=3']) {
    const { path, open } = diskFixture(t, pair);
    const witness = pin();
    const db = open(path, { pair, witness });
    const editor = new DatabaseSync(path);
    try {
      editor.exec(damage);
    } finally {
      editor.close();
    }
    assert.throws(() => db.changes(page('state')), unavailable);
    db.close();
    assert.throws(() => open(path, { pair, witness }), unavailable);
    assert.throws(() => open(), unavailable);
    assert.throws(() => open(path, { pair, witness: pin() }), unavailable);
  }
});
