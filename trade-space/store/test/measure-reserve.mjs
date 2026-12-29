// Submit a burst of signed commands to the real single writer and simulated institution.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { allocation35 } from '../../protocol/client.mjs';
import { deal, simulated, upload } from './simulation.mjs';
import { history } from './support.mjs';

const MiB = 1024 ** 2;
const elapsed = start => Math.round(performance.now() - start);

test('twelve concurrent commitments retain every upload and settle once each', async t => {
  const start = performance.now();
  const site = await simulated(t, { single: true });
  const { call, prepare, run, seller, buyer, arbitrator } = site;
  const orders = [];
  for (let i = 0; i < 12; i++) {
    orders.push(await site.approved(i % 2 ? 'buyer' : 'seller', { amount: 10001 + i }));
  }
  const recent = space => call(buyer, { op: 'recent', space, before: 0 });
  const queued = await Promise.all(orders.map(order => prepare(buyer, order.fund)));
  const submitted = performance.now();
  for (const packet of queued) {
    const result = run(packet);
    assert.deepEqual(run(packet), result);
  }
  const fundedMs = elapsed(submitted);
  const reopening = performance.now();
  site.reopen();
  const reopenMs = elapsed(reopening);
  const expected = (4096 - orders.length + 1) * MiB;
  for (const { space } of orders) {
    const { capacity } = await recent(space);
    assert.equal(capacity.reserved, true);
    assert.equal(capacity.providerBytesLeft, expected);
  }
  const uploads = orders.slice(0, 6).map(({ space }) => upload(space, Buffer.alloc(MiB, 65)));
  await Promise.all(uploads.map(action => call(seller, action)));
  const final = [];
  for (const [index, { basis, space }] of orders.entries()) {
    const page = await recent(space);
    assert.equal(page.capacity.reserved, index >= uploads.length);
    assert.equal(page.capacity.providerBytesLeft, expected - (index < uploads.length ? MiB : 0));
    const state = await call(buyer, deal(space));
    const opened = await call(seller, { ...basis, op: 'challenge', delivery: 0, base: 0,
      reason: 'Review scope.', evidence: [state.offer.seq] });
    const item = { ...basis, case: opened.seq };
    const answer = await call(buyer, { ...item, op: 'answer', reason: 'Compare scope.', evidence: [] });
    const sellerBps = [0, 3333, 6000, 10000][index % 4];
    const ruling = await call(arbitrator, { ...item, op: 'decide', answer: answer.seq,
      reason: 'Allocation based on approved scope.', evidence: [state.offer.seq], sellerBps });
    const { buyerReturn, sellerReturn } = allocation35(state.offer.action, sellerBps);
    if (sellerBps === 0) assert.equal(buyerReturn, state.offer.quote.buyerTotal);
    if (sellerBps === 10000) assert.equal(sellerReturn, state.offer.quote.sellerNet);
    final.push(await prepare(index % 2 ? seller : buyer, {
      ...item, op: 'execute', decision: ruling.seq, sellerBps, currency: 'USD',
      buyer: buyer.address, seller: seller.address, buyerReturn, sellerReturn,
    }));
  }
  const finishing = performance.now();
  for (const packet of final) assert.deepEqual(run(packet), run(packet));
  const executeMs = elapsed(finishing);
  site.reopen();
  for (const { space, quote } of orders) {
    const { events } = await call(buyer, history(space));
    assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data.op), ['fund', 'execute']);
    const { capacity } = await recent(space);
    assert.equal(capacity.reserved, false);
    assert.equal(capacity.providerBytesLeft, (4096 - uploads.length) * MiB);
    const { allocation: a } = (await call(seller, deal(space))).settlement;
    assert.equal(a.buyerCost + a.sellerCost, 0);
    assert.equal(a.buyerReturn + a.sellerReturn + a.keptEscrow + a.keptPlatform + a.keptPayment + a.keptPayout,
      quote.buyerTotal);
  }
  site.close();
  const tradeBytes = statSync(join(site.config.dir, 'trade.sqlite')).size;
  t.diagnostic(JSON.stringify({ orders: orders.length, postings: 2 * orders.length, fundedMs,
    reopenMs, executeMs, elapsedMs: elapsed(start), uploadedBytes: uploads.length * MiB, tradeBytes }));
});
