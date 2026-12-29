import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decision } from './decision.mjs';

test('one decision, no advance, the current revision and two independently balanced orders', { timeout: 90_000 }, () => {
  const result = decision();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([result.resolved, result.refunded, result.decisions, result.advances], [1, 1, 1, 0]);
  assert.deepEqual(result.checkpoints, [39, 40, 41, 109]);
  assert.ok(result.references >= result.checkpoints.length * 3);
  assert.equal(result.lostReplies, 2);
  assert.equal(result.reconcileMs.length, 2);
  assert.equal(result.ledgerReads, 4);
  assert.equal(result.journalRows, 4);
  assert.equal(result.offlineCopies, 2);
  assert.equal(result.offlineReceipts, 4);
  assert.ok(result.http && result.mcp && result.refusals && result.auditRows);
  assert.ok(result.maxRecentBytes && result.headroomBytes.every(n => n >= 1024 * 1024));
});
