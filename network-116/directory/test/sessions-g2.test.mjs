// G2: one isolated in-memory mesh index, ten independent signed posts, five per page.
// At 4096 live requests a new id must fail, while retries and page two still work.
// Freeze Date.now only for this test. At 120 seconds old pages fail and a fresh
// request succeeds. Closing the index releases the temporary database and sessions.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { pairId, verifyPost } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author } from './helpers.mjs';

test('G2 mesh sessions preserve assigned pages at capacity and expire at 120 seconds', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const index = openMeshIndex({ path: ':memory:' });
  t.after(() => index.close());

  const pair = pairId('http://127.0.0.1:11001', 'http://127.0.0.1:11002');
  const unseen = new Set();
  for (let i = 0; i < 10; i++) {
    const person = author('inn', pair);
    unseen.add(person.key.owner);
    index.merge({ record: person.post('民宿') });
  }
  assert.equal(unseen.size, 10);

  const ids = new Set();
  function request() {
    const requestId = newPeopleRequest(index.peopleEpoch);
    assert.ok(!ids.has(requestId));
    ids.add(requestId);
    return { mode: 'people', requestId, must: [['民宿']], limit: 5 };
  }

  const original = request();
  const first = index.search(original);
  assert.equal(first.records.length, 5);
  assert.ok(first.cursor);
  const next = { ...original, cursor: first.cursor };
  for (let i = 1; i < 4096; i++) {
    assert.equal(index.search(request()).records.length, 5);
  }
  const overflow = request();
  assert.equal(ids.size, 4097);
  assert.throws(() => index.search(overflow), { code: 'CAPACITY' });

  assert.ok(isDeepStrictEqual(index.search(original), first));
  const second = index.search(next);
  assert.equal(second.records.length, 5);
  assert.ok(second.cursor === null);
  for (const record of [...first.records, ...second.records]) {
    assert.ok(unseen.delete(verifyPost(record).owner));
  }
  assert.equal(unseen.size, 0);

  now += 119_999;
  assert.ok(isDeepStrictEqual(index.search(next), second));
  assert.throws(() => index.search(overflow), { code: 'CAPACITY' });
  now += 1;
  for (const page of [original, next]) {
    assert.throws(() => index.search(page), { code: 'INVALID_INPUT' });
  }
  assert.equal(index.search(request()).records.length, 5);
});
