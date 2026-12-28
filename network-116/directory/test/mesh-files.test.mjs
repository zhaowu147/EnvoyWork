import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId } from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author, diskFixture } from './helpers.mjs';

const first = 'http://127.0.0.1:24101';
const second = 'http://127.0.0.1:24102';
const state = { lane: 'state', after: 0, limit: 1 };

function withIndex(path, run) {
  const index = openMeshIndex({ path });
  try {
    return run(index);
  } finally {
    index.close();
  }
}

test('mesh files and both directory modes reject each other without conversion', (t) => {
  for (const pair of [undefined, pairId(first, second)]) {
    const fixture = diskFixture(t, pair);
    fixture.open().close();
    assert.throws(() => withIndex(fixture.path, () => {}));
    fixture.open().close();

    const key = withIndex(fixture.peer, index => index.key);
    assert.throws(() => fixture.open(fixture.peer));
    withIndex(fixture.peer, index => assert.ok(index.key === key));
  }
});

test('restart keeps the signing identity and replication epoch but rotates people requests', (t) => {
  const { path } = diskFixture(t);
  const before = withIndex(path, index => ({
    key: index.key,
    peopleEpoch: index.peopleEpoch,
    epoch: index.changes(state).epoch,
  }));
  withIndex(path, index => {
    assert.ok(index.peopleEpoch !== before.peopleEpoch);
    assert.ok(index.changes(state).epoch === before.epoch);
    const at = Date.now();
    const card = index.signCard({
      v: 1, node: first, key: index.key, at, until: at + 300000,
      peer: null, mailKey: null, epoch: index.peopleEpoch, neighbors: [],
    });
    const verified = verifyCard(card, first, at);
    assert.ok(verified.key === before.key && verified.epoch === index.peopleEpoch);
  });
});

test('mesh checkpoints survive reopen and an epoch reset affects only its source and lane', (t) => {
  const { path } = diskFixture(t);
  const saved = [
    [first, 'state', { epoch: 'a'.repeat(22), after: 11 }],
    [first, 'withdraw', { epoch: 'a'.repeat(22), after: 3 }],
    [second, 'state', { epoch: 'b'.repeat(22), after: 12 }],
    [second, 'withdraw', { epoch: 'b'.repeat(22), after: 5 }],
  ];
  function check(index) {
    for (const [node, lane, position] of saved) {
      assert.deepEqual(index.progress(node, lane), position);
    }
  }
  withIndex(path, index => {
    for (const [node, lane, position] of saved) {
      assert.deepEqual(index.progress(node, lane), { epoch: null, after: 0 });
      index.checkpoint(node, { lane, ...position });
    }
  });
  withIndex(path, index => {
    check(index);
    saved[0][2] = { epoch: 'c'.repeat(22), after: 0 };
    index.checkpoint(first, { lane: 'state', ...saved[0][2] });
  });
  withIndex(path, check);
});

test('invalid checkpoints and a competing writer cannot advance durable progress', (t) => {
  const { path } = diskFixture(t);
  const prior = { epoch: 'd'.repeat(22), after: 6 };
  const next = { lane: 'withdraw', epoch: prior.epoch, after: 7 };
  withIndex(path, index => {
    index.checkpoint(first, { lane: 'withdraw', ...prior });
    for (const node of [null, first + '/', first + '/path']) {
      assert.throws(() => index.progress(node, next.lane));
      assert.throws(() => index.checkpoint(node, next));
    }
    for (const bad of [{ lane: 'other' }, { epoch: '' }, { after: -1 }, { after: 1.5 }]) {
      assert.throws(() => index.checkpoint(first, { ...next, ...bad }));
    }
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec('BEGIN IMMEDIATE');
      assert.throws(() => index.checkpoint(first, next), { code: 'UNAVAILABLE' });
    } finally {
      blocker.close();
    }
  });
  withIndex(path, index => {
    assert.deepEqual(index.progress(first, next.lane), prior);
    index.checkpoint(first, next);
    assert.deepEqual(index.progress(first, next.lane), { ...prior, after: next.after });
  });
});

test('the closed index cannot issue cards and damaged signing material never creates a new identity', t => {
  const { path } = diskFixture(t);
  const index = openMeshIndex({ path });
  const at = Date.now();
  const body = {
    v: 1, node: first, key: index.key, at, until: at + 300_000,
    peer: null, mailKey: null, epoch: index.peopleEpoch, neighbors: [],
  };
  try {
    assert.throws(() => index.signCard({ ...body, neighbors: [first] }), { code: 'INVALID_RECORD' });
  } finally {
    index.close();
  }
  assert.throws(() => index.signCard(body), { code: 'UNAVAILABLE' });
  const writer = new DatabaseSync(path);
  try {
    writer.exec('UPDATE node SET secret=zeroblob(48)');
  } finally {
    writer.close();
  }
  assert.throws(() => withIndex(path, () => {}), { code: 'UNAVAILABLE' });
});

test('a failed merge cannot advance the feed or leak an uncommitted search candidate', t => {
  const disk = diskFixture(t);
  const source = disk.open(disk.peer, { pair: pairId(first, second) });
  const { post } = author('inn', pairId(first, second));
  source.submit(post('民宿'));
  const [item] = source.changes(state).items;
  withIndex(disk.path, index => {
    const blocker = new DatabaseSync(disk.path);
    try {
      blocker.exec('BEGIN; SELECT * FROM catalog');
      assert.throws(() => index.merge(item), { code: 'UNAVAILABLE' });
    } finally {
      blocker.close();
    }
    assert.equal(index.changes(state).next, 0);
    assert.equal(index.search({ terms: ['民宿'] }).records.length, 0);
    index.merge(item);
    assert.equal(index.changes(state).next, 1);
    assert.equal(index.search({ terms: ['民宿'] }).records.length, 1);
  });
});
