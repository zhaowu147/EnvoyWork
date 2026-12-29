import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispute } from './dispute.mjs';
import { operators } from './operators.mjs';

test('decisions need execution and each simulated transfer balances once', { timeout: 90_000 }, () => {
  const report = dispute();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.resolved, 2);
  assert.equal(report.refunded, 1);
  assert.equal(report.reconciled, 2);
  assert.equal(report.lostReplies, 2);
  assert.equal(report.ledgerReads, 9);
  assert.equal(report.journalRows, 9);
  assert.equal(report.reconcileMs.length, 2);
  assert.equal(report.fourReadMs.length, 2);
  assert.ok(report.http && report.mcp && report.auditRows && report.storeBytes && report.ledgerBytes);
});

test('two operators isolate their records and the same owners work through an outage', { timeout: 90_000 }, () => {
  const report = operators();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.localOnly, true);
  assert.equal(report.operators, 2);
  assert.equal(report.stoppedChecks, 3);
  assert.equal(report.foreignRefusals, 12);
  assert.equal(report.offlineCopies, 2);
  assert.equal(report.offlineReceipts, 3);
  assert.equal(report.ledgerReads, 3);
  assert.ok(report.http && report.mcp && report.copyBytes && report.storeBytes && report.ledgerBytes);
});
