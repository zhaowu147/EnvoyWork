import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempDisposableSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function run(args = [], interrupt = false) {
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew-outer-'));
  const root = realpathSync(space.path);
  const child = spawn(process.execPath, [join(import.meta.dirname, '../run.mjs'), ...args], {
    cwd: root, env: { TMPDIR: root, TMP: root, TEMP: root }, timeout: 90_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  let output = '';
  let errors = 0;
  child.stdout.on('data', part => { output += part.toString(); });
  child.stderr.on('data', part => { errors += part.length; });
  try {
    if (interrupt) {
      const deadline = performance.now() + 8000;
      for (;;) {
        const [folder] = readdirSync(root);
        // At least one child is already running. Don't wait until the full
        // scenario has succeeded before exercising signal cleanup.
        if (folder && existsSync(join(root, folder, 'site-1', 'directory.db'))) break;
        assert.ok(performance.now() < deadline && child.exitCode === null);
        await delay(10);
      }
      child.kill('SIGTERM');
    }
    const [code, signal] = await done;
    assert.ok(signal === null);
    assert.equal(errors, 0);
    assert.ok(output.length < 2048 && output.trim().split('\n').length === 1);
    let report;
    try { report = JSON.parse(output); } catch { assert.fail('Expected one aggregate'); }
    for (const [name, value] of Object.entries(report)) {
      assert.ok(/^[a-z][a-zA-Z]+$/.test(name));
      assert.ok(typeof value === 'boolean' || (Number.isSafeInteger(value) && value >= 0));
    }
    assert.equal(readdirSync(root).length, 0);
    assert.equal(report.cleanup, true);
    return { report, code };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await done;
  }
}

test('independent processes, forced stop, existing-only reopen and exact receipts', async () => {
  const { code, report } = await run();
  assert.equal(code, 0);
  const expected = {
    ok: true, failed: 0, timeouts: 0, interrupted: false, stage: 11,
    processes: 6, groups: 2, entrances: 2, independentFiles: 16, forcedStops: 1,
    staleIndexHits: 5, newContactRefusals: 3, unexpectedPuts: 0,
    healthyPublished: 1, healthyVerified: 1, nodesRetained: 3, mailboxesRetained: 2,
    filesRetained: 8, cursorsRejected: 2, editsConfirmed: 1, withdrawalsConfirmed: 1,
    offlineReceived: 2, confirmedNotReplayed: 2, physicalHosts: 1, separateMachines: false,
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(report[key], value);
  assert.ok(report.blockedPair > 0 && report.blockedMesh > 0);
});

test('no supplied endpoints or paths, no raw diagnostics', async () => {
  const { code, report } = await run(['--unexpected', 'synthetic-value']);
  assert.equal(code, 1);
  assert.ok(!report.ok && report.failed === 1 && report.stage === 0);
});

test('an interrupted start cancels children and removes only its temporary tree', async () => {
  const { code, report } = await run([], true);
  assert.equal(code, 1);
  assert.ok(report.interrupted && report.failed === 1 && !report.ok);
});
