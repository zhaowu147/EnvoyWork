// G3 thresholds use the actual fixed ceilings. Small signed fixtures cover
// idle collection, failures and restart. measure-guard.mjs fills a real file.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId, verifyHead } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { checkReserve, pageUsage, pressure } from '../storage.mjs';
import { author, diskFixture } from './helpers.mjs';

const pair = pairId('http://127.0.0.1:11001', 'http://127.0.0.1:11002');
const now = 1_800_000_000_000;
const state = { lane: 'state', after: 0, limit: 32 };
const withdraw = { ...state, lane: 'withdraw' };

test('70% and 85% compare each current pressure without rounding down or counting reusable pages', () => {
  const empty = { active: 0, retained: 0 };
  for (const [name, limit] of [['active', 150_000], ['retained', 1_000_000], ['pages', 2_097_152]]) {
    const level = n => name === 'pages' ? pressure(empty, n) : pressure({ ...empty, [name]: n }, 0);
    const warn = Math.ceil(limit * 70 / 100);
    const pause = Math.ceil(limit * 85 / 100);
    assert.equal(level(warn - 1), 'ok');
    assert.equal(level(warn), 'warning');
    assert.equal(level(pause - 1), 'warning');
    assert.equal(level(pause), 'paused');
  }
  const sql = free => source => ({
    get() {
      if (source === 'PRAGMA page_count') return { page_count: 2_097_152 };
      assert.equal(source, 'PRAGMA freelist_count');
      return { freelist_count: free };
    },
  });
  assert.equal(pressure(empty, pageUsage(sql(1_000_000)).usedPages), 'ok');
  assert.equal(checkReserve(sql(16_384)), 2_097_152 - 16_384);
  assert.throws(() => checkReserve(sql(16_383)), { code: 'CAPACITY' });
});

for (const [name, open] of [['directory', openDirectory], ['mesh', openMeshIndex]]) {
  test(name + ' validates guard and session options before opening files', t => {
    const { path } = diskFixture(t);
    for (const storeGuard of [0, 1, 'on', null, undefined]) {
      assert.throws(() => open({ path, storeGuard }), { code: 'INVALID_INPUT' });
    }
    for (const sessionLimit of [0, 4097, 8193, '8192', null, undefined]) {
      assert.throws(() => open({ path, sessionLimit }), { code: 'INVALID_INPUT' });
    }
    assert.ok(!existsSync(path));
    const db = open({ path, storeGuard: false, sessionLimit: 4096 });
    assert.equal(db.usage().sessionLimit, 4096);
    db.close();
    assert.throws(() => db.usage(), { code: 'UNAVAILABLE' });
  });

  test(name + ' idle ticks clear at most eight, keep signed proofs and reuse freed pages across restart', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const { path } = diskFixture(t);
    const options = { path, storeGuard: true, sessionLimit: 8192 };
    if (open === openDirectory) options.pair = pair;
    let db = open(options);
    t.after(() => db.close());
    const a = author('sample', pair);
    const text = 'x'.repeat(4096);
    for (let i = 0; i < 19; i++) {
      db.merge({ record: a.post(text, 1, { id: String(i), expiresAt: now + 1 }) });
    }
    db.merge({ record: a.withdraw(2, '18') });
    const before = db.usage();
    assert.equal(before.active, 18);
    assert.equal(before.sessionLimit, 8192);
    t.mock.timers.tick(999);
    assert.equal(db.usage().active, 18);
    t.mock.timers.tick(1);
    assert.equal(db.usage().active, 10);
    t.mock.timers.tick(50);
    assert.equal(db.usage().active, 2);
    t.mock.timers.tick(50);
    const cleared = db.usage();
    assert.equal(cleared.active, 0);
    assert.equal(cleared.retained, 19);
    assert.ok(cleared.freePages > before.freePages && cleared.usedPages < before.usedPages);
    assert.equal(cleared.usedPages, cleared.pageCount - cleared.freePages);
    db.close();

    t.mock.timers.setTime(now);
    db = open({ ...options, existing: true });
    const expired = db.changes(state).items;
    assert.equal(expired.length, 18);
    assert.ok(expired.every(item => Object.keys(item).length === 1 && verifyHead(item.expired).expiresAt === now + 1));
    assert.equal(db.changes(withdraw).items[0].record.body.action, 'withdraw');
    assert.equal(db.search({ terms: ['xxx'] }).records.length, 0);
    const reopened = db.usage();
    for (let i = 0; i < 5; i++) db.merge({ record: a.post(text, 2, { id: String(i) }) });
    const reused = db.usage();
    assert.equal(reused.active, 5);
    assert.equal(reused.retained, 19);
    assert.equal(reused.pageCount, reopened.pageCount);
    assert.ok(reused.freePages < reopened.freePages);
    db.close();
    t.mock.timers.tick(5000);
    assert.throws(() => db.usage(), { code: 'UNAVAILABLE' });
  });
}

test('an idle transaction blocked by another reader rolls back and retries after the lock clears', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const disk = diskFixture(t);
  const db = disk.open(disk.path, { storeGuard: true, pair });
  db.submit(author('expiry', pair).post('合成', 1, { expiresAt: now + 1 }));
  const reader = new DatabaseSync(disk.path);
  try {
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    t.mock.timers.tick(1000);
    assert.equal(db.usage().cleanupFailures, 1);
    assert.equal(db.usage().active, 1);
  } finally {
    reader.close();
  }
  t.mock.timers.tick(1000);
  assert.equal(db.usage().active, 0);
  assert.equal(db.changes(state).items.length, 1);
  assert.ok(db.changes(state).items[0].expired);
});

test('default store has no idle writer and guard respects the 256 active per-owner limit', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const disk = diskFixture(t);
  const a = author();
  const original = disk.open();
  original.submit(a.post('到期', 1, { expiresAt: now + 1 }));
  t.mock.timers.tick(5000);
  assert.equal(original.usage().active, 1);
  original.close();
  const db = disk.open(disk.path, { storeGuard: true, existing: true });
  t.mock.timers.tick(1000);
  assert.equal(db.usage().active, 0);
  for (let i = 0; i < 256; i++) db.submit(a.post('有效', 1, { id: String(i) }));
  const next = a.post('新帖', 1, { id: 'extra' });
  assert.throws(() => db.submit(next), { code: 'CAPACITY' });
  assert.equal(db.submit(a.post('更新', 2, { id: '0' })).version, 2);
  assert.equal(db.submit(a.withdraw(3, '0')).status, 'withdrawn');
  assert.equal(db.submit(next).status, 'stored');
  assert.equal(db.usage().active, 256);
});

test('expanded mesh admits 8192 distinct requests, preserves assigned pages and reclaims at 120s', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const index = openMeshIndex({ path: ':memory:', sessionLimit: 8192 });
  t.after(() => index.close());
  for (let i = 0; i < 10; i++) index.merge({ record: author('g3', pair).post('民宿') });
  const request = (term = '民宿') => ({
    mode: 'people', requestId: newPeopleRequest(index.peopleEpoch), must: [[term]], limit: 5,
  });
  const initial = request();
  const first = index.search(initial);
  assert.equal(first.records.length, 5);
  assert.equal(index.search(request('空页')).records.length, 0);
  for (let i = 2; i < 8192; i++) assert.equal(index.search(request()).records.length, 5);
  assert.equal(index.usage().sessions, 8192);
  assert.equal(index.usage().pools, 1);
  assert.throws(() => index.search(request()), { code: 'CAPACITY' });
  const second = index.search({ ...initial, cursor: first.cursor });
  const ids = records => records.map(record => record.body.owner);
  assert.equal(new Set(ids([...first.records, ...second.records])).size, 10);
  assert.equal(index.usage().pages, 8193);
  const retry = index.search(initial);
  assert.equal(retry.records.length, 5);
  assert.ok(retry.cursor === first.cursor);
  assert.ok(ids(retry.records).every((id, i) => id === first.records[i].body.owner));
  t.mock.timers.tick(120_000);
  assert.throws(() => index.search(initial), { code: 'INVALID_INPUT' });
  assert.equal(index.search(request()).records.length, 5);
  assert.equal(index.usage().sessions, 1);
});
