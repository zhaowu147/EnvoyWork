import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { newPeopleRequest, parsePeople } from '../../core/people.mjs';
import { createRotation } from '../rotation.mjs';

// Isolate the rotation cost. The synthetic index is already matched and frozen.
// No SQLite work, key generation, signature verification or network in this test.
test('10,000 matching addresses cover one round and retain every first page for retry', t => {
  const epoch = randomBytes(16).toString('base64url');
  const rotation = createRotation(epoch);
  const count = 10_000;
  const rows = Object.freeze(Array.from({ length: count }, (_, slot) => {
    const bytes = Buffer.alloc(32);
    bytes.writeUInt32BE(slot);
    return Object.freeze({
      owner: 'ew1:' + bytes.toString('base64url'), id: 'inn',
      slot: slot + 1, revision: 1, rank: 1,
    });
  }));
  let collects = 0;
  let resolutions = 0;
  function collect() {
    collects++;
    return rows;
  }
  function resolve(ref) {
    resolutions++;
    return ref;
  }

  const requests = Array.from({ length: count / 20 }, () => parsePeople({
    mode: 'people', requestId: newPeopleRequest(epoch), must: [['民宿']], limit: 20,
  }));
  const seen = new Set();
  const assigned = [];
  const before = process.memoryUsage();
  const started = performance.now();
  function timed(query) {
    const start = performance.now();
    const result = rotation.page({ query, now: Date.now(), collect, resolve });
    return { result, ms: performance.now() - start };
  }
  for (const query of requests) {
    const answer = timed(query);
    assert.equal(answer.result.records.length, 20);
    assert.ok(answer.result.cursor);
    for (const row of answer.result.records) seen.add(row.owner);
    assigned.push(answer);
  }
  const elapsed = performance.now() - started;
  const after = process.memoryUsage();
  assert.equal(seen.size, count);
  assert.equal(collects, requests.length);
  assert.equal(resolutions, count);

  const retries = requests.map((query, i) => {
    const answer = timed(query);
    assert.deepEqual(answer.result, assigned[i].result);
    return answer.ms;
  });
  assert.equal(collects, requests.length);
  assert.equal(resolutions, 2 * count);
  function p95(times) {
    const sorted = times.toSorted((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(3);
  }
  const mib = key => ((after[key] - before[key]) / 2 ** 20).toFixed(2);
  t.diagnostic('500 first pages, 10,000 unique, 0 missing, 0 repeated, 500 identical retries');
  t.diagnostic('cold ' + assigned[0].ms.toFixed(3) + ' ms, subsequent p95 '
    + p95(assigned.slice(1).map(x => x.ms)) + ' ms, retry p95 ' + p95(retries)
    + ' ms, round ' + elapsed.toFixed(2) + ' ms');
  t.diagnostic('delta including test bookkeeping: heap ' + mib('heapUsed') + ' MiB, RSS ' + mib('rss') + ' MiB');
});
