import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { author, diskFixture, open } from './helpers.mjs';

function request(db, options = {}) {
  return {
    mode: 'people',
    requestId: newPeopleRequest(db.peopleEpoch),
    must: [['民宿']],
    ...options,
  };
}

test('another writer invalidates fresh searches without changing the original snapshot', t => {
  const disk = diskFixture(t);
  const reader = disk.open();
  const writer = disk.open();
  const { post, withdraw } = author();
  const original = post('京都民宿');
  const edited = post('大阪民宿', 2);
  const first = request(reader);
  assert.deepEqual(reader.search(first).records, []);
  writer.submit(original);
  assert.deepEqual(reader.search(first).records, []);
  const second = request(reader);
  assert.deepEqual(reader.search(second).records, [original]);
  writer.submit(edited);
  assert.deepEqual(reader.search(second).records, []);
  const third = request(reader);
  assert.deepEqual(reader.search(third).records, [edited]);
  writer.submit(withdraw(3));
  assert.deepEqual(reader.search(third).records, []);
  assert.deepEqual(reader.search(request(reader)).records, []);

  reader.close();
  const reopened = disk.open();
  assert.notEqual(reopened.peopleEpoch, reader.peopleEpoch);
  assert.throws(() => reopened.search(third), { code: 'INVALID_INPUT' });
  assert.deepEqual(reopened.search(request(reopened)).records, []);
});

test('a conflict suspends retries and fresh results until a later version', t => {
  const db = open(t);
  const { post } = author();
  const original = post('民宿甲');
  db.submit(original);
  const prior = request(db);
  assert.deepEqual(db.search(prior).records, [original]);
  assert.throws(() => db.submit(post('民宿乙')), { code: 'CONFLICT' });
  assert.deepEqual(db.search(prior).records, []);
  assert.deepEqual(db.search(request(db)).records, []);
  const resolved = post('民宿丙', 2);
  db.submit(resolved);
  assert.deepEqual(db.search(prior).records, []);
  assert.deepEqual(db.search(request(db)).records, [resolved]);
});

test('expiry beyond cleanup batches changes the representative only on fresh searches', t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = open(t);
  const { post } = author();
  const fallback = post('民宿', 1, { id: 'z' });
  db.submit(fallback);
  for (let n = 0; n < 24; n++) {
    db.submit(post('无关', 1, { id: String(n), expiresAt: now + 49 }));
  }
  const best = post('京都民宿', 1, { expiresAt: now + 50 });
  db.submit(best);
  const options = { prefer: [['京都']] };
  const prior = request(db, options);
  assert.deepEqual(db.search(prior).records, [best]);
  t.mock.timers.tick(50);
  assert.deepEqual(db.search(prior).records, []);
  assert.deepEqual(db.search(request(db, options)).records, [fallback]);
});

test('a pair merge invalidates cached references even on a lower-version withdrawal', t => {
  const pair = pairId('https://west.example', 'https://east.example');
  const db = open(t, pair);
  const { post, withdraw } = author('inn', pair);
  const first = post('民宿', 5);
  db.merge({ record: first });
  const prior = request(db);
  assert.deepEqual(db.search(prior).records, [first]);
  db.merge({ record: withdraw(2) });
  assert.deepEqual(db.search(prior).records, []);
  db.merge({ record: first });
  assert.deepEqual(db.search(request(db)).records, []);
});

test('a corrupted signature cannot escape through a retry or a new search', t => {
  const disk = diskFixture(t);
  const db = disk.open();
  const record = author().post('民宿');
  db.submit(record);
  const prior = request(db);
  assert.deepEqual(db.search(prior).records, [record]);
  const writer = new DatabaseSync(disk.path);
  try {
    const damaged = { ...record, signature: author().post('民宿').signature };
    writer.prepare('UPDATE entries SET payload=?').run(JSON.stringify(damaged));
  } finally {
    writer.close();
  }
  for (const query of [prior, request(db)]) {
    assert.throws(() => db.search(query), { code: 'UNAVAILABLE' });
  }
});
