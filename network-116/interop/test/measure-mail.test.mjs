import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../measure-mail.mjs', import.meta.url));

function run(t, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-mail-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, env: { TMPDIR: root }, encoding: 'utf8', timeout: 15_000,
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

test('stores, opens, acknowledges and verifies removal in a disposable mailbox', t => {
  const result = run(t, '2');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.layer, 'mailbox.handle');
  assert.equal(report.attempted, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.skipped, 0);
  assert.equal(report.failureRate, 0);
  assert.equal(report.roundMs.count, 2);
  assert.equal(report.handleMs.reserve.count, 3);
  for (const name of ['put', 'pull', 'ack', 'status', 'cleanupPull']) {
    const { count, p50, p95, p99, max } = report.handleMs[name];
    assert.equal(count, 2);
    assert.ok(p50 > 0 && p50 <= p95 && p95 <= p99 && p99 === max);
  }
  assert.ok(report.diskBytes > 0 && report.peakRssBytes > 0 && report.ciphertextBytes > 6000);
});
