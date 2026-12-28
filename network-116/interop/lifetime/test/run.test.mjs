import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposableSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('../run.mjs', import.meta.url));

async function run({ invalid = false, interrupt = false } = {}) {
  using parent = mkdtempDisposableSync(join(tmpdir(), 'ew lifetime-'));
  const args = invalid ? [command, parent.path] : [command];
  const child = spawn(process.execPath, args, {
    env: { TMPDIR: parent.path }, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const done = once(child, 'close');
  if (interrupt) {
    for (let i = 0; i < 500 && child.exitCode === null; i++) {
      if (readdirSync(parent.path).length) {
        child.kill('SIGTERM');
        break;
      }
      await sleep(10);
    }
  }
  const [code, signal] = await done;
  assert.equal(signal, null);
  assert.equal(code, invalid || interrupt ? 1 : 0);
  assert.ok(stderr === '' && !stdout.includes(parent.path) && stdout.trim().split('\n').length === 1);
  assert.equal(readdirSync(parent.path).length, 0);
  try {
    return JSON.parse(stdout);
  } catch {
    assert.fail('invalid aggregate');
  }
}

function checkSummary(value) {
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      assert.ok(/^[a-zA-Z][a-zA-Z0-9]*$/.test(key));
      checkSummary(item);
    }
    if (Object.hasOwn(value, 'fileBytes')) {
      assert.equal(value.fileBytes, value.pages * value.pageBytes);
      assert.equal(value.reusableBytes, value.freePages * value.pageBytes);
      assert.equal(value.usedPageBytes + value.reusableBytes, value.fileBytes);
    }
  } else {
    assert.ok(typeof value === 'boolean' || (Number.isFinite(value) && value >= 0)
      || ['CAPACITY', 'INVALID_RECORD', 'CONFLICT'].includes(value));
  }
}

test('signed operations, restarts, deadlines and storage projections stay separate and anonymous', async () => {
  const result = await run();
  assert.ok(result.ok && result.temporaryRemoved);
  checkSummary(result);
  const { directory, mailbox } = result.measured;
  assert.ok(directory.nodeIdentityVerified && directory.reopen.rejectedCursors === 1);
  assert.equal(directory.evidence.ignoredReplays, 3);
  assert.equal(directory.cleanup.live, 480);
  assert.equal(directory.cleanup.expiredHeads, 600);
  assert.equal(directory.cleanup.withdrawals, 20);
  assert.equal(directory.refill.rows, 1700);
  assert.equal(mailbox.firstTaken.taken, 256);
  assert.ok(mailbox.full.held === 1024 && !mailbox.full.packetBytes && mailbox.full.proofBytes > 0);
  assert.equal(mailbox.rejections.heldFullAfterReopen, 'CAPACITY');
  assert.equal(mailbox.rejections.replayedPull, 'CONFLICT');
  assert.equal(mailbox.rejections.expiredTaken, 'INVALID_RECORD');
  assert.ok(mailbox.backlog.held > 0 && mailbox.cleanup.held === 0);
  assert.ok(mailbox.cleanup.freePages > mailbox.refill.freePages);
  assert.equal(mailbox.refill.pending, 256);
  const { directoryPerCopy, mailboxPerCopy } = result.projected;
  assert.equal(directoryPerCopy.active, 110_000);
  assert.equal(directoryPerCopy.retained, 770_000);
  assert.equal(directoryPerCopy.dayAtRetainedLimit, 475);
  assert.equal(mailboxPerCopy.held, 3_000_000);
  assert.equal(result.projected.twoCopiesAllPendingCipherBytes, 2 * 3_000_000 * 4096);
});

test('path arguments fail before creating any storage', async () => {
  const result = await run({ invalid: true });
  assert.ok(!result.ok && result.stage === 'options' && result.code === 'INVALID_INPUT');
  assert.equal(result.temporaryRemoved, false);
});

test('SIGTERM stops an isolated run and clears its temporary files', async () => {
  const result = await run({ interrupt: true });
  assert.ok(!result.ok && result.code === 'INTERRUPTED' && result.temporaryRemoved);
});
