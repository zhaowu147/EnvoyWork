import assert from 'node:assert/strict';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import test from 'node:test';
import { newPeopleRequest } from '../../core/people.mjs';
import { author, diskFixture, open } from './helpers.mjs';

function request(db, options = {}) {
  return {
    mode: 'people', requestId: newPeopleRequest(db.peopleEpoch),
    must: [['民宿', '民泊']], ...options,
  };
}

test('directory groups by signed text, selects one best post and expands one address', t => {
  const db = open(t);
  const guide = author();
  const a = guide.post('民泊 中日双语 入住指南', 1, { id: 'Z' });
  const b = guide.post('民宿 中日双语 入住指南', 1, { id: 'a' });
  const c = guide.post('民宿 中日双语', 1, { id: '0', keywords: ['入住指南'] });
  const kyoto = author().post('京都民宿经营，中日双语');
  const ad = author().post('广告', 1, { keywords: ['民宿', '中日双语', '入住指南'] });
  const split = author();
  for (const record of [
    ad, b, c, kyoto, a, split.post('民宿'), split.post('中日双语', 1, { id: 'other' }),
    author().post('民宿 中日', 1, { keywords: ['双语'] }),
    author().post('中日双语', 1, { keywords: ['民', '宿'] }),
  ]) db.submit(record);

  const conditions = { must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']] };
  const query = request(db, conditions);
  assert.deepEqual(db.search(query), {
    mode: 'people', requestId: query.requestId, records: [a, kyoto, ad], cursor: null,
  });
  const expanded = request(db, { ...conditions, owner: guide.key.owner, limit: 2 });
  const first = db.search(expanded);
  assert.deepEqual(first.records, [a, b]);
  assert.ok(first.cursor);
  const last = db.search({ ...expanded, cursor: first.cursor });
  assert.deepEqual(last.records, [c]);
  assert.equal(last.cursor, null);
  assert.deepEqual(db.search(expanded), first);
});

test('FTS alternatives are literal, Unicode-aware and complete at the maximum group count', t => {
  const db = open(t);
  const signed = author().post('民宿\0Cafe\u0301 "OR" 😀\u0001 (a*) a-b', 1, { keywords: ['民泊運営'] });
  db.submit(signed);
  const terms = ['宿', ' Café ', '"OR"', '😀', '\u0001', '(a*)', 'a-b', '民泊運営'];
  const must = terms.map((term, i) => [term, 'unused-' + i, 'no-' + i, 'absent-' + i]);
  assert.deepEqual(db.search(request(db, { must })).records, [signed]);
  for (const word of ['宿Café', 'b民泊', 'a*b', '* OR *']) {
    assert.deepEqual(db.search(request(db, { must: [[word]] })).records, []);
  }
});

test('bad modes, mixed shapes and accessors cannot reach either search protocol', t => {
  const db = open(t);
  const query = request(db);
  assert.equal(Buffer.from(db.peopleEpoch, 'base64url').length, 16);
  assert.equal(Buffer.from(db.peopleEpoch, 'base64url').toString('base64url'), db.peopleEpoch);
  let accessed = false;
  for (const input of [
    { ...query, terms: ['民宿'] }, { ...query, mode: 'other' }, { ...query, limit: 21 },
    { ...query, must: [['民宿'], ['民宿', '民泊']] }, { ...query, cursor: null },
    { ...query, must: [['民\0宿']] }, { terms: ['民宿'], mode: undefined },
    { ...query, get mode() { accessed = true; return 'people'; } },
    new Proxy(query, { get() { accessed = true; } }),
  ]) assert.throws(() => db.search(input), { code: 'INVALID_INPUT', message: 'INVALID_INPUT' });
  assert.equal(accessed, false);
  assert.deepEqual(db.search({ terms: ['民宿'] }), { records: [], cursor: null });
});

function countScans(t) {
  let scans = 0;
  const iterate = StatementSync.prototype.iterate;
  t.mock.method(StatementSync.prototype, 'iterate', function (...params) {
    if (this.sourceSQL.includes('hits MATCH')) scans++;
    return iterate.apply(this, params);
  });
  return () => scans;
}

test('equivalent requests reuse the index scan, but preferences and membership invalidate it', t => {
  const db = open(t);
  const person = author();
  db.submit(person.post('民宿'));
  db.submit(person.post('民泊 体验', 1, { id: 'extra' }));
  const scans = countScans(t);
  db.search(request(db));
  db.search(request(db, { must: [['民泊', ' 民宿 ', '民宿']], limit: 1 }));
  db.search(request(db, { owner: person.key.owner }));
  assert.equal(scans(), 1);
  assert.equal(db.search(request(db, { prefer: [['体验']] })).records[0].body.id, 'extra');
  assert.equal(scans(), 2);
  db.submit(person.withdraw(2, 'extra'));
  assert.deepEqual(db.search(request(db)).records.map(record => record.body.id), ['inn']);
  assert.equal(scans(), 3);
});

test('cache eviction includes empty groups and a hot entry cannot outlive its original deadline', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const db = open(t);
  const scans = countScans(t);
  const first = request(db);
  db.search(first);
  for (let i = 0; i < 64; i++) db.search(request(db, { must: [['empty' + i]] }));
  assert.equal(scans(), 65);
  db.search(first);
  assert.equal(scans(), 65);
  db.search(request(db));
  assert.equal(scans(), 66);
  t.mock.timers.tick(119_999);
  db.search(request(db));
  assert.equal(scans(), 66);
  t.mock.timers.tick(1);
  db.search(request(db));
  assert.equal(scans(), 67);
});

test('all addresses beyond the old 512-post window remain reachable in one search', t => {
  const db = open(t);
  const expected = new Set();
  for (let i = 0; i < 521; i++) {
    const record = author().post('民宿');
    expected.add(record.body.owner);
    db.submit(record);
  }
  const query = request(db);
  let page = db.search(query);
  let pages = 0;
  while (true) {
    assert.equal(page.records.length, Math.min(20, expected.size));
    for (const record of page.records) assert.ok(expected.delete(record.body.owner));
    pages++;
    if (!page.cursor) break;
    assert.ok(pages < 27);
    page = db.search({ ...query, cursor: page.cursor });
  }
  assert.equal(expected.size, 0);
  assert.equal(pages, 27);
});

test('a failed expiry commit does not consume a public position or bind a request', t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const disk = diskFixture(t);
  const db = disk.open();
  for (let i = 0; i < 3; i++) db.submit(author().post('民宿'));
  db.submit(author().post('无关', 1, { expiresAt: now + 10 }));
  const next = () => request(db, { limit: 1 });
  const first = db.search(next());
  const failed = next();
  const blocker = new DatabaseSync(disk.path);
  try {
    blocker.exec('BEGIN; SELECT * FROM catalog');
    t.mock.timers.tick(10);
    assert.throws(() => db.search(failed), { code: 'UNAVAILABLE' });
  } finally {
    blocker.close();
  }
  const second = db.search(next());
  const third = db.search(next());
  const owners = [first, second, third].map(page => page.records[0].body.owner);
  assert.equal(new Set(owners).size, 3);
  // A failed transaction left no successful page under this request ID.
  assert.deepEqual(db.search({ ...failed, must: [['无关']] }).records, []);
});

test('changing a higher group does not reset the six people sharing the other two places', t => {
  const db = open(t);
  const preferred = author();
  const others = new Set();
  for (let n = 0; n < 6; n++) {
    const person = author();
    db.submit(person.post('民宿经营'));
    others.add(person.key.owner);
  }
  for (let version = 1; version <= 3; version++) {
    const guide = preferred.post('民宿 入住指南 ' + version, version);
    db.submit(guide);
    const input = request(db, { prefer: [['入住指南']], limit: 3 });
    const page = db.search(input);
    assert.deepEqual(page.records[0], guide);
    assert.equal(page.records.length, 3);
    for (const record of page.records.slice(1)) assert.ok(others.delete(record.body.owner));
    assert.deepEqual(db.search(input), page);
  }
  assert.equal(others.size, 0);
});

test('100 addresses rotate across five first pages despite unrelated writes, expansions and post search', t => {
  const db = open(t);
  const people = Array.from({ length: 100 }, () => author('z'));
  const unseen = new Set(people.map(person => person.key.owner));
  for (const person of people) db.submit(person.post('京都民宿 中日双语'));
  for (let index = 0; index < 5; index++) {
    const must = index % 2
      ? [['中日双语'], ['民泊', '民宿']]
      : [[' 民宿 ', '民泊'], ['中日双语']];
    const first = db.search(request(db, { must }));
    assert.equal(first.records.length, 20);
    for (const record of first.records) assert.ok(unseen.delete(record.body.owner));
    const person = people[index];
    db.submit(person.post('民宿 中日双语', 1, { id: 'a' }));
    const expanded = db.search(request(db, { must, owner: person.key.owner }));
    assert.deepEqual(expanded.records.map(record => record.body.id), ['a', 'z']);
    db.submit(person.post('无关信息', 1, { id: 'other' }));
    assert.equal(db.search({ terms: ['民宿'] }).records.length, 20);
  }
  assert.equal(unseen.size, 0);
});
