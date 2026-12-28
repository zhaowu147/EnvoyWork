// G2 tests call the public storage API directly: the CLI's file locks and
// argument checks must not be the only protection against creating a new DB.
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, linkSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId } from '../../core/index.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author, diskFixture } from './helpers.mjs';

const node = 'http://127.0.0.1:11001';
const pair = pairId(node, 'http://127.0.0.1:11002');
const other = pairId(node, 'http://127.0.0.1:11003');
const state = { lane: 'state', after: 0, limit: 1 };
const bad = { code: 'INVALID_INPUT' };
const unavailable = { code: 'UNAVAILABLE' };

function withStore(open, options, run) {
  const db = open(options);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

for (const [role, open] of [['directory', openDirectory], ['mesh', openMeshIndex]]) {
  test(role + ' only opens an initialized file when existing is true', t => {
    const { path } = diskFixture(t);
    for (const existing of [0, 1, null, undefined, 'true']) {
      assert.throws(() => open({ path, existing }), bad);
    }
    assert.throws(() => open({ path: ':memory:', existing: true }), bad);
    assert.throws(() => open({ path, existing: true }), unavailable);
    assert.ok(!existsSync(path));
    for (const data of ['', 'invalid', Buffer.alloc(4096)]) {
      writeFileSync(path, data, { mode: 0o600 });
      assert.throws(() => open({ path, existing: true }), unavailable);
      assert.ok(readFileSync(path).equals(Buffer.from(data)));
    }
    unlinkSync(path);
    open({ path, existing: false }).close();
    const before = readFileSync(path);
    open({ path, existing: true }).close();
    assert.ok(readFileSync(path).equals(before));
    appendFileSync(path, 'trailing bytes');
    assert.throws(() => open({ path, existing: true }), unavailable);
  });

  test(role + ' rejects links, sidecar aliases, and valid headers with damaged constraints', t => {
    const { path, peer } = diskFixture(t);
    open({ path }).close();
    for (const link of [symlinkSync, linkSync]) {
      link(path, peer);
      assert.throws(() => open({ path: peer, existing: true }), unavailable);
      unlinkSync(peer);
    }
    for (const suffix of ['-wal', '-shm', '-journal']) {
      symlinkSync(path, path + suffix);
      assert.throws(() => open({ path, existing: true }), unavailable);
      unlinkSync(path + suffix);
    }
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA ignore_check_constraints=ON; UPDATE catalog SET floor=-1');
    } finally {
      writer.close();
    }
    const damaged = readFileSync(path);
    assert.throws(() => open({ path, existing: true }), unavailable);
    assert.ok(readFileSync(path).equals(damaged));
  });

  test(role + ' refuses concurrent writers and never recreates a lost or replaced store', t => {
    const { path, peer } = diskFixture(t);
    open({ path }).close();
    const busy = new DatabaseSync(path);
    try {
      busy.exec('BEGIN IMMEDIATE');
      assert.throws(() => open({ path, existing: true }), unavailable);
    } finally {
      busy.close();
    }
    withStore(open, { path, existing: true }, db => {
      assert.throws(() => open({ path, existing: true }), unavailable);
      renameSync(path, peer);
      assert.throws(() => db.search({ terms: ['test'] }), unavailable);
      assert.ok(!existsSync(path));
      writeFileSync(path, 'replacement', { flag: 'wx' });
      assert.throws(() => db.search({ terms: ['test'] }), unavailable);
    });
    assert.ok(readFileSync(path, 'utf8') === 'replacement');
    unlinkSync(path);
    renameSync(peer, path);
    open({ path, existing: true }).close();
  });
}

test('existing stores keep group, identity, progress and withdrawal while rotating search state', t => {
  const { path, peer } = diskFixture(t, pair);
  const person = author('synthetic', pair);
  const post = person.post('test');
  const withdrawal = person.withdraw(2);
  const progress = { epoch: 'x'.repeat(22), after: 7 };
  const old = withStore(openDirectory, { path, pair }, db => {
    db.submit(post);
    db.checkpoint({ lane: 'state', ...progress });
    return { epoch: db.changes(state).epoch, people: db.peopleEpoch };
  });
  const cache = withStore(openMeshIndex, { path: peer }, index => {
    index.merge({ record: post });
    index.checkpoint(node, { lane: 'state', ...progress });
    return { epoch: index.changes(state).epoch, people: index.peopleEpoch, key: index.key };
  });
  for (const config of [{ path }, { path, pair: other }, { path: peer, pair }]) {
    assert.throws(() => openDirectory({ ...config, existing: true }), unavailable);
  }
  assert.throws(() => openMeshIndex({ path, existing: true }), unavailable);
  const directory = { path, pair, existing: true };
  const mesh = { path: peer, existing: true };
  withStore(openDirectory, directory, db => {
    assert.ok(db.changes(state).epoch === old.epoch && db.peopleEpoch !== old.people);
    assert.ok(db.read(person.key).record.signature === post.signature);
    assert.ok(db.progress('state').after === progress.after);
    db.submit(withdrawal);
  });
  withStore(openMeshIndex, mesh, index => {
    assert.ok(index.changes(state).epoch === cache.epoch && index.peopleEpoch !== cache.people);
    assert.ok(index.key === cache.key && index.progress(node, 'state').after === progress.after);
    index.merge({ record: withdrawal });
  });
  withStore(openDirectory, directory, db => {
    assert.ok(db.read(person.key).record.signature === withdrawal.signature);
  });
  withStore(openMeshIndex, mesh, index => {
    index.merge({ record: post });
    assert.equal(index.search({ terms: ['test'] }).records.length, 0);
    const [{ record }] = index.changes({ ...state, lane: 'withdraw' }).items;
    assert.ok(record.signature === withdrawal.signature && index.key === cache.key);
  });
});
