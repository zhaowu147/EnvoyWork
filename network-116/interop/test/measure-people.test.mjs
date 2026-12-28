import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../measure-people.mjs', import.meta.url));

function run(t, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-people-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, ...args], {
    env: { TMPDIR: root }, cwd: root, timeout: 10_000, encoding: 'utf8',
  });
  assert.deepEqual(readdirSync(root), []);
  assert.doesNotMatch(result.stdout + result.stderr, /ew1:|民宿|民泊|privateKey|signature|sqlite3/);
  return result;
}

test('a partial final batch covers the exact remainder in a disposable disk database', t => {
  const result = run(t, '41');
  assert.equal(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout);
  assert.equal(stats.layer, 'directory');
  assert.equal(stats.storage, 'disk');
  assert.equal(stats.batches, 3);
  assert.equal(stats.count, 41);
  assert.equal(stats.covered, 41);
  assert.equal(stats.pageSize, 20);
  assert.ok(stats.diskBytes > 0 && stats.memoryBytes.peakRss > 0);
  assert.ok(stats.buildMs > 0 && stats.firstMs > 0 && stats.roundMs >= stats.firstMs);
  const { count, p50, p95, p99, max } = stats.repeatMs;
  assert.equal(count, 2);
  assert.ok(p50 > 0 && p50 <= p95 && p95 <= p99 && p99 === max);
});

test('the size is bounded and no database or remote target can be supplied', t => {
  for (const args of [['0'], ['10001'], ['1e3'], ['20', 'ignored.sqlite']]) {
    const result = run(t, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage/);
  }
});
