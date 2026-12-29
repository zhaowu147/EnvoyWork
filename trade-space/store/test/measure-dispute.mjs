// Isolated local sizing run. Prepare signatures before each three-command burst.
import assert from 'node:assert/strict';
import { readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deal } from './simulation.mjs';
import { deposit, execute, fixture, propose, respond, ruling } from './case-support.mjs';

function bytes(dir) {
  return readdirSync(dir).reduce((total, file) => total + statSync(join(dir, file)).size, 0);
}

const round = value => Math.round(value * 10) / 10;
function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const p = fraction => round(sorted[Math.ceil(fraction * sorted.length) - 1]);
  return { count: sorted.length, median: p(0.5), p95: p(0.95), max: p(1) };
}

test('twelve disputes with three outcomes, queued calls and one interrupted final execution', async t => {
  const site = await fixture(t);
  const { call, run, prepare, buyer, seller, arbitrator, config } = site;
  const waitMs = [];
  const serviceMs = [];
  const totalMs = [];
  const start = performance.now();
  const samples = [];
  let reopenMs, recoveryMs;
  for (let group = 0; group < 4; group++) {
    const batch = [];
    for (let i = 0; i < 3; i++) {
      const order = await site.approved((group + i) % 2 ? 'seller' : 'buyer', { amount: 10000 });
      const { space, basis, fund } = order;
      await call(buyer, fund);
      const state = await call(seller, deal(space));
      assert.equal(state.phase, 'funded');
      const challenge = { ...basis, op: 'challenge', delivery: 0, base: 0,
        reason: 'Review the scope.', evidence: [state.offer.seq] };
      const item = await propose(site, { ...order, challenge });
      await call(buyer, respond(item, i === 0));
      await call(seller, respond(item, true));
      if (i > 0) await call(buyer, deposit(item, buyer));
      if (i === 1) {
        await call(seller, deposit(item, seller));
        await call(arbitrator, ruling(item));
      }
      let action;
      if (i === 2) {
        const { seq: request } = await call(seller, { ...basis, op: 'cancel' });
        action = { ...basis, op: 'refund', request, amount: fund.amount, currency: fund.currency, payee: buyer.address };
      } else {
        action = execute(await call(buyer, deal(space)));
      }
      batch.push({ packet: await prepare(buyer, action), space, outcome: i === 2 ? 'refunded' : 'resolved' });
    }

    // All three requests are ready together. The single writer must complete each synchronously.
    const queued = performance.now();
    for (const item of batch) {
      const interrupted = group === 3 && item === batch[1];
      const offline = config.escrowDir + '-offline';
      if (interrupted) renameSync(config.escrowDir, offline);
      const begun = performance.now();
      try { run(item.packet); }
      finally { if (interrupted) renameSync(offline, config.escrowDir); }
      const end = performance.now();
      waitMs.push(begun - queued);
      if (!interrupted) {
        serviceMs.push(end - begun);
        totalMs.push(end - queued);
      }
    }
    if (group === 3) {
      const { space } = batch[1];
      const pending = (await call(seller, deal(space))).pending;
      assert.equal(pending.op, 'execute');
      const stopped = performance.now();
      site.reopen();
      reopenMs = round(performance.now() - stopped);
      const retry = performance.now();
      await call(seller, { op: 'reconcile', space, target: pending.reference });
      recoveryMs = round(performance.now() - retry);
      assert.equal((await call(buyer, deal(space))).settlement.reference, pending.reference);
    }
    for (const { space, outcome } of batch) {
      const final = await call(arbitrator, deal(space));
      assert.equal(final.pending, null);
      assert.equal(final.phase, outcome);
      samples.push(final.dispute.deposits.length);
      await call(seller, { op: 'close', space });
    }
  }
  assert.deepEqual(samples, [0, 2, 1, 0, 2, 1, 0, 2, 1, 0, 2, 1]);
  site.close();
  t.diagnostic(JSON.stringify({
    spaces: samples.length, agreed: 4, ruled: 4, singleAdvanceRefunds: 4,
    ledgerWrites: samples.length * 2 + samples.reduce((a, b) => a + b, 0),
    elapsedMs: round(performance.now() - start), waitMs: distribution(waitMs),
    serviceMs: distribution(serviceMs), totalMs: distribution(totalMs), reopenMs, recoveryMs,
    tradeBytes: bytes(config.dir), ledgerBytes: bytes(config.escrowDir),
  }));
});
