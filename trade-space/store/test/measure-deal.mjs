// Optional local sizing run. Timings include signing, verification, the trade store and ledger child.
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deal, simulated } from './simulation.mjs';

function bytes(dir) {
  return readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
}

test('twelve local spaces with six releases and six mutual refunds', async t => {
  const site = await simulated(t);
  const { buyer, seller, call, approved, config } = site;
  const times = [];
  const start = performance.now();
  async function submit(who, action) {
    const sent = performance.now();
    await call(who, action);
    times.push(performance.now() - sent);
    const state = await call(who, deal(action.space));
    assert.equal(state.pending, null);
    assert.equal(state.phase, { fund: 'funded', release: 'released', refund: 'refunded' }[action.op]);
  }
  for (let i = 0; i < 12; i++) {
    const { basis, fund, space, quote } = await approved(i % 2 ? 'buyer' : 'seller');
    await submit(buyer, fund);
    if (i % 2) {
      const { seq: delivery } = await call(seller, { ...basis, op: 'deliver', note: 'Delivered', files: [], base: 0 });
      await call(buyer, { ...basis, op: 'accept', delivery });
      await submit(buyer, { op: 'release', ...basis, delivery, amount: quote.sellerNet,
        currency: fund.currency, payee: seller.address });
    } else {
      const { seq: request } = await call(seller, { ...basis, op: 'cancel' });
      await submit(buyer, { op: 'refund', ...basis, request, amount: quote.buyerTotal,
        currency: fund.currency, payee: buyer.address });
    }
    await call(buyer, { op: 'close', space });
  }
  const elapsedMs = Math.round(performance.now() - start);
  const before = performance.now();
  site.reopen();
  const reopenMs = Math.round(performance.now() - before);
  site.close();
  times.sort((a, b) => a - b);
  const percentile = fraction => Math.round(times[Math.ceil(times.length * fraction) - 1] * 10) / 10;
  t.diagnostic(JSON.stringify({
    spaces: 12, externalWrites: times.length, elapsedMs, reopenMs, p50Ms: percentile(0.5),
    p95Ms: percentile(0.95), maxMs: percentile(1), tradeBytes: bytes(config.dir), ledgerBytes: bytes(config.escrowDir),
  }));
});
