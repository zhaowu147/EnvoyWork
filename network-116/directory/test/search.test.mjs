import assert from 'node:assert/strict';
import test from 'node:test';
import { author, diskFixture, open } from './helpers.mjs';

const invalid = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const unavailable = { code: 'UNAVAILABLE' };

test('NFC, case, code points and quoted FTS syntax are literal across separately searched fields', t => {
  const db = open(t);
  const { key, post } = author();
  // NUL is allowed in signed text and must not truncate the index or the record.
  const original = post('京都民宿\0Cafe\u0301 "OR" 😀\u0001 & 100%_*', 1, {
    keywords: ['民泊運営', 'Guest House'],
  });
  db.submit(original);
  for (const terms of [
    ['京'], ['京都'], ['民泊', '民宿', 'G'], ['Café', '😀'],
    ['"'], ['"OR"'], ['%_*'], ['\u0001'], [' guest ', 'GUEST', '京都'],
    ['京', '都', '民', '宿', '泊', '運', '営', 'House'],
  ]) {
    assert.deepEqual(db.search({ terms }), { records: [original], cursor: null });
  }
  for (const terms of [
    ['京都', '大阪'], ['宿Cafe'], ['運営Guest'], ['宿民泊'], ['* OR *'], ['g%est'], ['ab cd'],
  ]) {
    assert.deepEqual(db.search({ terms }), { records: [], cursor: null });
  }
  assert.throws(() => db.search({ terms: ['京都\0民宿'] }), invalid);
  assert.deepEqual(db.read(key), { status: 'active', record: original });
});

test('read and search reject excess fields, malformed queries and ambiguous values', t => {
  const db = open(t);
  const { key } = author();
  for (const query of [
    null, [], '京都', {}, { terms: [] }, { terms: '京都' }, { terms: [''] }, { terms: ['  '] },
    { terms: [null] }, { terms: ['\udcff'] }, { terms: ['\0'] }, { terms: ['a\0b'] },
    { terms: new Array(2) }, { terms: Array(9).fill('京') }, { terms: ['京'.repeat(33)] },
    { terms: ['京'], owner: key.owner }, { terms: ['x'], cursor: null }, { terms: ['x'], cursor: '' },
    { terms: ['x'], cursor: '0'.repeat(70) }, { terms: ['x'], cursor: 'x'.repeat(1024) },
    ...[0, -1, 1.5, 51, '1', null, undefined].map(limit => ({ terms: ['a'], limit })),
  ]) assert.throws(() => db.search(query), invalid);
  for (const query of [
    null, undefined, [], {}, { ...key, owner: 'not-an-owner' }, { ...key, id: 'not/an/id' },
    { ...key, version: 1 }, { ...key, id: 'x'.repeat(81) },
  ]) assert.throws(() => db.read(query), invalid);
  assert.deepEqual(db.search({ terms: ['京'.repeat(32)], limit: 50 }), { records: [], cursor: null });
  db.close();
  assert.throws(() => db.read(key), unavailable);
  assert.throws(() => db.search({ terms: ['京'] }), unavailable);
});

test('largest accepted fields are retained and indexed without clipping', t => {
  const db = open(t);
  const { post } = author();
  const record = post('x'.repeat(4090) + '京都', 1, {
    id: 'i'.repeat(80), keywords: Array.from({ length: 16 }, (_, i) => 'a'.repeat(94) + String(i)),
  });
  db.submit(record);
  assert.deepEqual(db.search({ terms: ['京都', record.body.keywords.at(-1)] }).records, [record]);
});

test('a page is stable on retry, skips stale hits and does not absorb later changes', t => {
  const db = open(t);
  const { post, withdraw } = author();
  for (let i = 0; i < 67; i++) db.submit(post('京都民宿', 1, { id: String(i) }));
  const query = { terms: ['京都', '民'] };
  const first = db.search(query);
  assert.equal(first.records.length, 20);
  const request = { ...query, cursor: first.cursor, limit: 50 };
  const rest = db.search(request);
  assert.equal(rest.records.length, 47);
  assert.equal(rest.cursor, null);
  assert.deepEqual(db.search(request).records, rest.records);
  const all = [...first.records, ...rest.records];
  assert.equal(new Set(all.map(row => row.body.id)).size, 67);
  db.submit(withdraw(2, rest.records[0].body.id));
  db.submit(post('京都民宿改版', 2, { id: rest.records[1].body.id }));
  db.submit(post('京都民宿新发'));
  const { records, cursor } = db.search(request);
  assert.deepEqual(records, rest.records.slice(2));
  assert.equal(cursor, null);
  assert.equal(db.search({ terms: ['改版'] }).records.length, 1);
  assert.equal(db.search({ terms: ['新发'] }).records.length, 1);
});

test('cursor binds the open instance, original query and issue time across pages', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const disk = diskFixture(t);
  const db = disk.open();
  const { post } = author();
  const query = { terms: ['民宿'], limit: 1 };
  for (let i = 0; i < 4; i++) db.submit(post('民宿', 1, { id: String(i) }));
  const { cursor } = db.search(query);
  assert.ok(cursor);
  const changed = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1);
  assert.throws(() => db.search({ ...query, cursor: changed }), invalid);
  assert.throws(() => db.search({ terms: ['民'], cursor }), invalid);
  assert.throws(() => open(t).search({ ...query, cursor }), invalid);
  t.mock.timers.tick(14 * 60 * 1000);
  const next = db.search({ ...query, cursor });
  assert.ok(next.cursor);
  t.mock.timers.tick(60 * 1000);
  assert.throws(() => db.search({ ...query, cursor: next.cursor }), invalid);
  const fresh = db.search(query);
  db.close();
  assert.throws(() => disk.open().search({ ...query, cursor: fresh.cursor }), invalid);
});

test('a sparse result with over 512 false candidates has an explicit continuation', t => {
  const db = open(t);
  for (let group = 0; group < 3; group++) {
    const { post } = author();
    // Every sampled bigram is present, but no field contains the entire term.
    for (let i = 0; i < 175; i++) db.submit(post('ab bc cd de', 1, { id: String(i) }));
  }
  const query = { terms: ['abcde'] };
  const page = db.search(query);
  assert.deepEqual(page.records, []);
  assert.ok(page.cursor);
  assert.deepEqual(db.search({ ...query, cursor: page.cursor }), { records: [], cursor: null });
});

test('a batch skips an expired second page and retains live candidates', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = open(t);
  const { post } = author();
  for (let i = 0; i < 40; i++) {
    db.submit(post('民宿', 1, { id: String(i), expiresAt: i % 2 ? null : now + 50 }));
  }
  const initial = db.search({ terms: ['民宿'], limit: 50 }).records;
  const first = db.search({ terms: ['民宿'], limit: 5 });
  t.mock.timers.tick(50);
  const rest = db.search({ terms: ['民宿'], limit: 50, cursor: first.cursor });
  assert.deepEqual(rest.records, initial.slice(5).filter(record => record.body.expiresAt === null));
  assert.equal(rest.cursor, null);
});
