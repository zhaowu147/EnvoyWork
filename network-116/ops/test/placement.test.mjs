import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { plan } from '../placement.mjs';

const site = { capacity: 240, load: 0, reserve: 20 };
const pair = [site, site];
const input = { pagesPerSecond: 60, recordsPerPage: 5, pairs: [pair] };

function run(value, status = 0) {
  const script = fileURLToPath(new URL('../placement.mjs', import.meta.url));
  const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + script, script], {
    env: {}, input: typeof value === 'string' ? value : JSON.stringify(value), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, status);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

test('five verified records per page require 300 keys at both original sites at 60 pages/s', () => {
  assert.deepEqual(run(input), {
    status: 'defer', demand: 300, room: 220, shortfall: 80,
    limits: [{ pair: 0, room: 220, pressure: 0 }], recommendation: [],
  });
  const forty = run({ ...input, pagesPerSecond: 40 });
  assert.equal(forty.status, 'fit');
  assert.deepEqual(forty.recommendation, [{ pair: 0, keysPerSecond: 200 }]);
  assert.deepEqual(run({ ...input, pairs: [pair, pair] }).recommendation,
    [{ pair: 0, keysPerSecond: 150 }, { pair: 1, keysPerSecond: 150 }]);
});

test('one busy or missing original site controls its pair even when another pair can help', () => {
  const busy = { ...site, load: 300 };
  const rows = [[site, busy], [site, { ...site, capacity: 0, reserve: 0 }], pair];
  const report = plan({ ...input, pagesPerSecond: 44, pairs: rows });
  assert.equal(report.limits[0].pressure, 80);
  assert.equal(report.room, 220);
  assert.deepEqual(report.recommendation, [{ pair: 2, keysPerSecond: 220 }]);
  assert.equal(plan({ ...input, pairs: rows }).status, 'defer');
});

test('bounded proportional planning covers exactly the request without consuming a reserve', () => {
  const pairs = Array.from({ length: 32 }, (_, i) => [site, { ...site, load: 7 * i }]);
  for (let p = 1; p <= 800; p++) {
    const { room, demand, recommendation } = plan({ ...input, pagesPerSecond: p, pairs });
    assert.equal(recommendation.reduce((n, item) => n + item.keysPerSecond, 0), demand <= room ? demand : 0);
    for (const item of recommendation) assert.ok(item.keysPerSecond <= 220 - 7 * item.pair);
  }
});

test('only anonymous integer counts are accepted, with no index multiplier or error echo', () => {
  for (const invalid of [
    { ...input, indexes: 2 }, { ...input, pairs: [] }, { ...input, pairs: [pair.slice(1)] },
    { ...input, pairs: Array(33).fill(pair) }, { ...input, pagesPerSecond: 1.1 },
    { ...input, recordsPerPage: 21 }, { ...input, pairs: [[site, { ...site, capacity: 241 }]] },
    { ...input, pairs: [[site, { ...site, load: -1 }]] }, { ...input, pairs: [[site, { ...site, reserve: '0' }]] },
  ]) assert.throws(() => plan(invalid));
  for (const bad of ['{', ' '.repeat(16385) + JSON.stringify(input), { ...input, address: 'redact' }]) {
    assert.deepEqual(run(bad, 1), { error: 'INVALID_INPUT' });
  }
});
