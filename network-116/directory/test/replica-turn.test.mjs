import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId, toHead } from '../../core/index.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author, diskFixture } from './helpers.mjs';

const node = 'http://127.0.0.1:11201';
const peer = 'http://127.0.0.1:11202';
const pair = pairId(node, peer);
const epoch = 'synthetic_epoch_116';
const position = { epoch, after: 17 };
const state = { lane: 'state', ...position };
const withdraw = { lane: 'withdraw', ...position };
const initial = { epoch: null, after: 0 };
const invalid = { code: 'INVALID_RECORD' };
const unavailable = { code: 'UNAVAILABLE' };
const entry = record => ({ record });
const rows = (db, lane = 'state') => db.changes({ lane, after: 0, limit: 32 }).items;

// For these small, default-locking rollback-journal files the SQLite header
// counter at byte 24 advances on a committed write. It is not an fsync timer.
const counter = path => readFileSync(path).readUInt32BE(24);

for (const mesh of [false, true]) {
  const label = mesh ? 'mesh' : 'pair';
  function fixture(t, path, existing = false) {
    const db = mesh ? openMeshIndex({ path, existing }) : openDirectory({ path, pair, existing });
    t.after(() => db.close());
    const args = mesh ? [node] : [];
    return {
      db,
      progress: lane => db.progress(...args, lane),
      checkpoint: request => db.checkpoint(...args, request),
      merge: (items, lane, end) => db.mergeBatch(...args, items, lane, end),
    };
  }

  test(label + ' commits four sequential changes and a gapped page position in one durable write', t => {
    const disk = diskFixture(t);
    const old = fixture(t, disk.peer);
    const batch = fixture(t, disk.path);
    const a = author('one', pair);
    const changed = a.post('original', 5);
    const items = [changed, a.post('competing', 5), a.post('resolved', 7),
      a.post('another', 1, { id: 'two' })].map(entry);
    const before = counter(disk.peer);
    for (const item of items) old.db.merge(item);
    old.checkpoint(state);
    assert.equal(counter(disk.peer) - before, 5);

    const start = counter(disk.path);
    assert.equal(batch.merge(items, 'state', state), undefined);
    assert.equal(counter(disk.path) - start, 1);
    batch.merge(items, 'state', state);
    assert.equal(counter(disk.path) - start, 1, 'identical replay must not dirty the file');
    assert.deepEqual(rows(batch.db), rows(old.db));
    assert.equal(batch.db.changes({ lane: 'state', after: 0, limit: 4 }).next, 4);
    assert.deepEqual(batch.progress('state'), position);
    assert.equal(batch.db.usage().active, 2);
    assert.equal(batch.db.usage().retained, 2);
    assert.equal(batch.db.search({ terms: ['original'] }).records.length, 0);
    assert.equal(batch.db.search({ terms: ['resolved'] }).records.length, 1);
    batch.db.close();

    const reopened = fixture(t, disk.path, true);
    assert.deepEqual(reopened.progress('state'), position);
    assert.deepEqual(rows(reopened.db), rows(old.db));
    reopened.merge(items, 'state', state);
    assert.equal(reopened.db.changes({ lane: 'state', after: 4, limit: 4 }).items.length, 0);
    const one = counter(disk.peer);
    old.merge([entry(a.withdraw(2))], 'withdraw', withdraw);
    assert.equal(counter(disk.peer) - one, 1, 'one change and its position share a commit');
  });

  test(label + ' rejects a forged withdrawal after the valid prefix and replays from the prior checkpoint', t => {
    const { path } = diskFixture(t);
    const a = author('one', pair);
    const live = ['one', 'two', 'three', 'four'].map(id => entry(a.post('current', 9, { id })));
    const gone = live.map(item => entry(a.withdraw(2, item.record.body.id)));
    const db = fixture(t, path);
    db.merge(live, 'state', state);
    const prior = { epoch, after: 3 };
    db.checkpoint({ lane: 'withdraw', ...prior });
    const bad = structuredClone(gone);
    bad[2].record.body.version = 1;
    assert.throws(() => db.merge(bad, 'withdraw', withdraw), invalid);
    db.db.close();

    const resumed = fixture(t, path, true);
    assert.deepEqual(resumed.progress('withdraw'), prior);
    assert.deepEqual(resumed.progress('state'), position);
    assert.deepEqual(rows(resumed.db, 'withdraw'), gone.slice(0, 2));
    assert.deepEqual(rows(resumed.db), live.slice(2));
    assert.equal(resumed.db.usage().active, 2);
    resumed.merge(gone, 'withdraw', withdraw);
    resumed.merge(live, 'state');
    assert.equal(resumed.db.usage().active, 0);
    assert.equal(resumed.db.usage().retained, 4);
    assert.equal(resumed.db.changes({ lane: 'withdraw', after: 0, limit: 4 }).next, 4);
    assert.deepEqual(resumed.progress('withdraw'), position);
    assert.deepEqual(rows(resumed.db), []);
  });

  test(label + ' rolls back a late sequence failure including the FTS write and counters', t => {
    const { path } = diskFixture(t);
    fixture(t, path).db.close();
    // Set only the issued counter of this stopped private fixture. The second
    // snapshot cannot allocate a position, after its row and FTS mutation.
    const fixtureFile = new DatabaseSync(path);
    try {
      fixtureFile.prepare("UPDATE lanes SET issued=? WHERE lane='state'").run(Number.MAX_SAFE_INTEGER - 1);
    } finally { fixtureFile.close(); }
    const a = author('one', pair);
    const first = entry(a.post('retained'));
    const updated = entry(a.post('discarded', 2));
    const receiver = fixture(t, path);
    assert.throws(() => receiver.merge([first, updated], 'state', state), { code: 'CAPACITY' });
    receiver.db.close();
    const resumed = fixture(t, path, true);
    assert.deepEqual(resumed.progress('state'), initial);
    assert.deepEqual(rows(resumed.db), [first]);
    assert.equal(resumed.db.usage().active, 1);
    assert.equal(resumed.db.usage().retained, 1);
    assert.deepEqual(resumed.db.search({ terms: ['retained'] }).records, [first.record]);
    assert.equal(resumed.db.search({ terms: ['discarded'] }).records.length, 0);
    resumed.merge([entry(a.withdraw(1))], 'withdraw', withdraw);
    assert.equal(resumed.db.usage().active, 0);
  });

  test(label + ' blocked final commit cannot acknowledge either the changes or the checkpoint', t => {
    const { path } = diskFixture(t);
    const receiver = fixture(t, path);
    const a = author('one', pair);
    const items = [entry(a.post('before')), entry(a.post('after', 2))];
    const reader = new DatabaseSync(path);
    try {
      reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
      assert.throws(() => receiver.merge(items, 'state', state), unavailable);
    } finally { reader.close(); }
    receiver.db.close();
    const resumed = fixture(t, path, true);
    assert.deepEqual(resumed.progress('state'), initial);
    assert.deepEqual(rows(resumed.db), []);
    resumed.merge(items, 'state', state);
    assert.deepEqual(rows(resumed.db), [items[1]]);
    assert.deepEqual(resumed.progress('state'), position);
  });

  test(label + ' verifies expiry, conflict and suppressed records independently within a turn', t => {
    const now = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ['Date'], now });
    const { path } = diskFixture(t);
    const receiver = fixture(t, path);
    const a = author('one', pair);
    const expired = { expired: toHead(a.post('old', 3, { expiresAt: now })) };
    const conflict = { conflict: [toHead(a.post('north', 4)), toHead(a.post('south', 4))] };
    const late = entry(a.post('suppressed', 1));
    const forged = structuredClone(late);
    forged.record.body.text = 'changed';
    assert.throws(() => receiver.merge([expired, conflict, late, forged], 'state', state), invalid);
    assert.deepEqual(rows(receiver.db), [conflict]);
    assert.equal(receiver.db.usage().active, 0);
    assert.deepEqual(receiver.progress('state'), initial);
    const future = { expired: toHead(a.post('later', 5, { expiresAt: now + 1 })) };
    assert.throws(() => receiver.merge([future], 'state', state), invalid);
    t.mock.timers.tick(1);
    receiver.merge([future, late], 'state', state);
    receiver.db.close();
    t.mock.timers.setTime(now - 100);
    const resumed = fixture(t, path, true);
    assert.deepEqual(rows(resumed.db), [future]);
    assert.deepEqual(resumed.progress('state'), position);
  });

  test(label + ' validates turn bounds, lane and checkpoint before recording progress', t => {
    const { path } = diskFixture(t);
    const receiver = fixture(t, path);
    const a = author('one', pair);
    const item = entry(a.post('valid'));
    const getter = [item];
    Object.defineProperty(getter, '0', { get: () => assert.fail('accessor invoked') });
    for (const items of [[], Array(5).fill(item), getter, new Proxy([item], {}), new Array(2)]) {
      assert.throws(() => receiver.merge(items, 'state', state), { code: 'INVALID_INPUT' });
    }
    for (const end of [withdraw, { ...state, after: 0 }, { ...state, epoch: null }, { ...state, after: -1 }]) {
      assert.throws(() => receiver.merge([item], 'state', end), { code: 'INVALID_INPUT' });
    }
    assert.throws(() => receiver.merge([item], 'withdraw', withdraw), invalid);
    assert.deepEqual(rows(receiver.db), []);
    assert.deepEqual(receiver.progress('state'), initial);
    assert.deepEqual(receiver.progress('withdraw'), initial);
  });
}

test('neither a single directory nor a witness-bound directory exposes an unguarded batch path', t => {
  const disk = diskFixture(t, pair);
  const single = disk.open(disk.peer, {});
  assert.equal(single.mergeBatch, undefined);
  const previous = disk.open();
  const witness = { node: 'http://127.0.0.1:11203', stamp: randomBytes(16).toString('base64url') };
  const guarded = disk.open(disk.path, { pair, witness });
  assert.equal(guarded.mergeBatch, undefined);
  const items = [entry(author('one', pair).post('synthetic'))];
  assert.throws(() => previous.mergeBatch(items, 'state', state), unavailable);
  assert.deepEqual(guarded.progress('state'), initial);
  assert.deepEqual(rows(guarded), []);
});

test('mesh progress admission failure leaves the valid merge durable and the page replayable', t => {
  const index = openMeshIndex({ path: ':memory:' });
  t.after(() => index.close());
  const source = i => 'http://127.0.0.1:' + (12000 + i);
  for (let i = 0; i < 128; i++) index.checkpoint(source(i), state);
  const a = author('one', pair);
  const items = [entry(a.withdraw(1))];
  assert.throws(() => index.mergeBatch(node, items, 'withdraw', withdraw), { code: 'CAPACITY' });
  assert.deepEqual(index.progress(node, 'withdraw'), initial);
  assert.deepEqual(rows(index, 'withdraw'), items);
  index.checkpoint(source(0), { lane: 'state', epoch: null, after: 0 });
  index.mergeBatch(node, items, 'withdraw', withdraw);
  assert.deepEqual(index.progress(node, 'withdraw'), position);
  assert.equal(index.changes({ lane: 'withdraw', after: 0, limit: 1 }).next, 1);
});
