import assert from 'node:assert/strict';
import { test } from 'node:test';
import { funded } from './funded.mjs';

test('independent simulation preserves funding, delivery, holds, recovery and mutual refund', { timeout: 90_000 }, () => {
  const report = funded();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.roles, 2);
  assert.equal(report.released, 1);
  assert.equal(report.refunded, 1);
  assert.equal(report.reconciled, 2);
  assert.equal(report.pending, report.reconciled);
  assert.equal(report.lostReplies, 2);
  assert.equal(report.ledgerReads, 6);
  assert.equal(report.journalRows, 4);
  assert.ok(report.http && report.mcp && report.refusals && report.tradeBytes && report.ledgerBytes);
});
