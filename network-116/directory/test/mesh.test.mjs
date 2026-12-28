import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId, toHead, verifyPost } from '../../core/index.mjs';
import { verifyMeshItem } from '../../core/mesh.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author, diskFixture } from './helpers.mjs';

const pairA = pairId('https://a.example', 'https://b.example');
const pairB = pairId('https://c.example', 'https://d.example');
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const capacity = { code: 'CAPACITY', message: 'CAPACITY' };
const state = { lane: 'state', after: 0, limit: 32 };
const withdraw = { ...state, lane: 'withdraw' };
const terms = { terms: ['民宿'] };

function open(t, path = ':memory:') {
  const index = openMeshIndex({ path });
  t.after(() => index.close());
  return index;
}

function people(index, options = {}) {
  return { mode: 'people', requestId: newPeopleRequest(index.peopleEpoch), must: [['民宿']], ...options };
}

function only(page, original) {
  assert.equal(page.records.length, 1);
  assert.ok(verifyPost(page.records[0]).pair === original.body.pair);
  assert.ok(page.records[0].signature === original.signature);
}

test('an identical owner and id in two original groups stays independent through conflicts and withdrawal', t => {
  const { path } = diskFixture(t);
  let index = open(t, path);
  assert.ok(!('submit' in index || 'read' in index || 'privateKey' in index));
  const person = author('inn', pairA);
  const a = person.post('京都民宿 入住指南', 3);
  const b = person.post('奈良民宿', 3, { pair: pairB });
  index.merge({ record: b });
  index.merge({ record: a });
  assert.equal(index.search(terms).records.length, 2);
  const preferred = people(index, { prefer: [['入住指南']] });
  only(index.search(preferred), a);
  only(index.search(people(index)), pairA < pairB ? a : b);
  const expand = people(index, { owner: person.key.owner, limit: 1 });
  const first = index.search(expand);
  only(first, pairA < pairB ? a : b);
  assert.ok(first.cursor);
  only(index.search({ ...expand, cursor: first.cursor }), pairA < pairB ? b : a);
  assert.throws(() => index.merge({ conflict: [toHead(a), toHead(b)] }), invalid);

  index.merge({ record: person.post('另一份民宿信息', 3) });
  only(index.search(terms), b);
  assert.equal(index.search(preferred).records.length, 0);
  const conflict = index.changes(state).items.find(item => item.conflict);
  assert.ok(conflict.conflict.every(head => head.pair === pairA));
  index.close();
  index = open(t, path);
  only(index.search(terms), b);
  const resolved = person.post('民宿改版', 5);
  index.merge({ record: resolved });
  assert.equal(index.search(terms).records.length, 2);
  index.merge({ record: person.withdraw(2) });
  index.merge({ record: person.post('民宿旧副本', 9) });
  only(index.search(terms), b);
  assert.ok(index.changes(withdraw).items[0].record.body.pair === pairA);
  assert.equal(index.changes(state).items.length, 1);
});

test('people rotation uses one membership across groups, including a repeated address', t => {
  const index = open(t);
  const unseen = new Set();
  for (let i = 0; i < 100; i++) {
    const person = author('inn', i % 2 ? pairA : pairB);
    unseen.add(person.key.owner);
    index.merge({ record: person.post('民宿经营') });
    if (i % 10 === 0) index.merge({ record: person.post('民宿经营', 2, { pair: pairA }) });
  }
  assert.equal(index.changes(state).more, true);
  for (let i = 0; i < 5; i++) {
    const page = index.search(people(index));
    assert.equal(page.records.length, 20);
    for (const record of page.records) {
      const body = verifyPost(record);
      assert.ok(body.pair && unseen.delete(body.owner));
    }
  }
  assert.equal(unseen.size, 0);
});

test('multi-hop replay and a reversed fork do not reissue a current snapshot', t => {
  const peers = [open(t), open(t), open(t)];
  const person = author('inn', pairA);
  const other = author('inn', pairB);
  const record = person.post('京都民宿');
  peers[0].merge({ record });
  peers[0].merge({ record: other.post('奈良民宿') });
  function circulate(lane, total) {
    for (let hop = 0; hop < 6; hop++) {
      const source = peers[hop % 3];
      const next = peers[(hop + 1) % 3];
      let after = 0;
      for (let n = 0; n < total; n++) {
        const page = source.changes({ lane, after, limit: 1 });
        assert.equal(page.items.length, 1);
        assert.equal(page.more, n < total - 1);
        const item = verifyMeshItem(page.items[0], lane);
        next.merge(item);
        next.merge(item);
        if (item.conflict) next.merge({ conflict: item.conflict.toReversed() });
        after = page.next;
      }
    }
  }
  circulate('state', 2);
  for (const index of peers) assert.equal(index.changes(state).next, 2);
  peers[0].merge({ record: person.post('不同民宿') });
  circulate('state', 2);
  for (const index of peers) {
    index.merge({ record });
    assert.equal(index.changes(state).next, 3);
    assert.equal(index.search(terms).records.length, 1);
  }
  peers[0].merge({ record: person.withdraw(1) });
  circulate('withdraw', 1);
  for (const index of peers) {
    index.merge({ record });
    assert.equal(index.changes(withdraw).next, 1);
    assert.equal(index.changes({ ...state, after: 3 }).items.length, 0);
  }
});

test('expiration exports signed heads only and cannot revive after restart or a clock rollback', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { path } = diskFixture(t);
  let index = open(t, path);
  const remote = open(t);
  const person = author('inn', pairA);
  const record = person.post('民宿', 1, { expiresAt: now + 1 });
  index.merge({ record });
  const expired = toHead(record);
  assert.throws(() => index.merge({ expired }), invalid);
  t.mock.timers.tick(1);
  assert.throws(() => index.merge({ record }), invalid);
  const page = index.changes(state);
  assert.equal(page.items.length, 1);
  assert.ok(page.items[0].expired?.digest === expired.digest);
  remote.merge(page.items[0]);
  assert.equal(remote.search(terms).records.length, 0);
  index.close();
  t.mock.timers.setTime(now);
  index = open(t, path);
  index.merge(page.items[0]);
  assert.equal(index.search(terms).records.length, 0);
  assert.equal(index.changes({ ...state, after: page.next }).items.length, 0);
});

test('single-directory posts, modified originals, injected private fields and accessors cannot enter the feed', t => {
  const index = open(t);
  const record = author('inn', pairA).post('民宿');
  let touched = false;
  for (const item of [
    { record: author().post('民宿') },
    { record: { ...record, body: { ...record.body, pair: pairB } } },
    { record, packet: {} }, { packet: {} }, { expired: toHead(record) },
    { get record() { touched = true; return record; } },
    new Proxy({ record }, { get() { touched = true; } }),
  ]) assert.throws(() => index.merge(item), invalid);
  assert.equal(touched, false);
  assert.equal(index.changes(state).next, 0);
  assert.equal(index.changes(withdraw).next, 0);
});

test('all groups share the same active quota and withdrawals release capacity', t => {
  const index = open(t);
  const person = author('inn', pairA);
  for (let i = 0; i < 128; i++) {
    for (const pair of [pairA, pairB]) {
      index.merge({ record: person.post('民宿', 1, { id: String(i), pair }) });
    }
  }
  const extra = person.post('民宿', 1, { pair: pairB });
  assert.throws(() => index.merge({ record: extra }), capacity);
  index.merge({ record: person.withdraw(2, '0') });
  index.merge({ record: extra });
  const owner = person.key.owner;
  const page = index.search(people(index, { owner }));
  assert.equal(page.records.length, 20);
  assert.ok(page.cursor);
});

test('progress is bounded, idempotent and independent of the feed, with explicit release', t => {
  const { path } = diskFixture(t);
  const index = open(t, path);
  const node = i => 'http://127.0.0.1:' + (5200 + i);
  const checkpoint = { lane: 'state', epoch: 'a'.repeat(24), after: 7 };
  for (let i = 0; i < 128; i++) index.checkpoint(node(i), checkpoint);
  assert.throws(() => index.checkpoint(node(128), checkpoint), capacity);
  const record = author('inn', pairA).post('民宿');
  index.merge({ record });
  const observer = new DatabaseSync(path, { readOnly: true });
  try {
    const version = () => observer.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    index.checkpoint(node(0), checkpoint);
    index.merge({ record });
    assert.equal(version(), before);
  } finally {
    observer.close();
  }
  index.checkpoint(node(0), { lane: 'state', epoch: null, after: 0 });
  index.checkpoint(node(128), checkpoint);
  assert.equal(index.changes(state).next, 1);
});
