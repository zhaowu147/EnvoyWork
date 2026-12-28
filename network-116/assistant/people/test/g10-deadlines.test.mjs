import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOwner, signPost } from '../../../core/index.mjs';
import { withDeadline } from '../../finder/index.mjs';
import { createPeopleFinder } from '../index.mjs';

const node = 'http://127.0.0.1:53111';
const peopleEpoch = 'A'.repeat(22);
const query = { must: [['sample']] };
const page = ({ mode, requestId }, records = [], cursor = null) =>
  ({ scope: 'local', mode, requestId, records, cursor });

function sample() {
  const { owner, privateKey } = createOwner();
  return signPost({
    action: 'publish', owner, id: 'entry', version: 1, audience: 'public',
    contact: false, text: 'sample', keywords: [], expiresAt: null,
  }, privateKey);
}

test('one six-second people search, a two-second read balance and a fresh explicit page', async t => {
  let now = 25;
  t.mock.method(performance, 'now', () => now);
  const record = sample();
  const calls = [];
  const local = {
    node, peopleEpoch,
    search: withDeadline((input, deadline) => {
      calls.push(['search', now, deadline, Object.keys(input).sort()]);
      now += 6000;
      return input.cursor ? page(input) : page(input, [record], 'more');
    }),
    read: withDeadline((input, deadline) => {
      calls.push(['read', now, deadline, Object.keys(input).sort()]);
      now += 1900;
      return { scope: 'local', status: 'active', record };
    }),
  };
  const finder = createPeopleFinder({ local });
  const first = await finder.find(query);
  assert.equal(first.status, 'partial');
  assert.deepEqual(first.records, [record]);
  assert.equal(first.incomplete, false);
  const next = await finder.find({ ...query, requestId: first.requestId, cursor: first.cursor });
  assert.equal(next.status, 'empty');
  assert.deepEqual(calls, [
    ['search', 25, 8025, ['limit', 'mode', 'must', 'requestId']],
    ['read', 6025, 8025, ['id', 'owner']],
    ['search', 7925, 15925, ['cursor', 'limit', 'mode', 'must', 'requestId']],
  ]);
});

test('four late people queries cannot overwrite unavailable, admit a fifth or spend reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const record = sample();
  const stalled = Promise.withResolvers();
  let searches = 0;
  let reads = 0;
  const finder = createPeopleFinder({ local: {
    node, peopleEpoch,
    async search(input) {
      if (++searches > 4) return page(input);
      await stalled.promise;
      return page(input, [record]);
    },
    read() { reads++; return { scope: 'local', status: 'active', record }; },
  } });
  const pending = Array.from({ length: 4 }, () => finder.find(query));
  await nextTurn();
  assert.equal((await finder.find(query)).status, 'capacity');
  now = 8000;
  t.mock.timers.tick(8000);
  const results = await Promise.all(pending);
  assert.ok(results.every(entry => entry.status === 'unavailable' && entry.records.length === 0));
  assert.equal((await finder.find(query)).status, 'capacity');
  assert.equal(searches, 4);
  stalled.resolve();
  await nextTurn();
  assert.equal(reads, 0);
  assert.ok(results.every(entry => entry.status === 'unavailable' && entry.records.length === 0));
  assert.equal((await finder.find(query)).status, 'empty');
  assert.equal(searches, 5);
});
