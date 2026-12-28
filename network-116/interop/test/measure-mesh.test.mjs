import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { distribution } from '../measure-mesh.mjs';

const script = fileURLToPath(new URL('../measure-mesh.mjs', import.meta.url));

function run(t, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-mesh-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, env: { TMPDIR: root }, encoding: 'utf8', timeout: 65_000,
  });
  assert.deepEqual(readdirSync(root), []);
  const output = result.stdout + result.stderr;
  assert.ok(!output.includes(root));
  assert.doesNotMatch(output, /ew1:|合成|privateKey|signature|nonce|\.sqlite|[\w-]{43,}/);
  return result;
}

test('accepts only one decimal round count from 1 through 10', t => {
  for (const args of [[], ['0'], ['11'], ['01'], ['1e0'], ['1', 'ignored.sqlite']]) {
    const result = run(t, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage/);
  }
});

test('failures remain in the percentile denominator', () => {
  const result = distribution([Infinity, 100, 200, 3100]);
  assert.equal(result.failed, 1);
  assert.equal(result.p50, 200);
  assert.equal(result.p95, null);
  assert.equal(result.p99, null);
  assert.equal(result.within3s, 2);
  assert.equal(result.within10s, 3);
  assert.equal(distribution([]).p50, null);
});

test('four packaged services propagate, verify and remove one post', t => {
  const result = run(t, '1');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.failed, false);
  assert.equal(report.resources.services, 4);
  assert.ok(report.resources.stateBytes > 0);
  assert.ok(report.cold.servicesMs > 0 && report.cold.joinMs > 0);
  for (const stage of [report.publish, report.withdraw]) {
    assert.equal(stage.attempted, 1);
    assert.equal(stage.skipped, 0);
    assert.equal(stage.confirmed.within10s, 1);
  }
  assert.equal(report.publish.searchAndVerify.within10s, 1);
  assert.equal(report.withdraw.removed.within10s, 1);
});
