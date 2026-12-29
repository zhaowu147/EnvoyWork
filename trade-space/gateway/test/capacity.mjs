// Optional loopback check with real signed actions all the way to the ordinary event limit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { newId } from '../../protocol/client.mjs';
import { site, submit } from './local.mjs';

for (const boundary of [4094, 4093]) {
  test('funding at event ' + boundary, { timeout: 60_000 }, async t => {
    const service = await site(t, { rules: 'trade-3.5' });
    const { owner: buyer, guest: seller, packet, act } = service;
    const { space } = await service.open();
    await act(seller, {
      op: 'offer', space, base: 0, terms: 'Deliver a file.', files: [],
      amount: 10000, currency: 'USD', plan: 'standard', escrowBps: 5000, platformBps: 5000,
      payment: 'bank', payout: 'bank',
    });
    const { offer } = await act(buyer, { op: 'deal', space });
    const { agreement } = offer;
    const approval = { op: 'approve', agreement, space };
    await act(buyer, approval);
    const last = await act(seller, approval, true);
    for (let i = last.seq + 1; i <= boundary; i++) {
      const message = await act(buyer, { op: 'say', space, text: 'A' }, i % 2 === 1);
      assert.equal(message.seq, i);
    }
    const latest = { op: 'recent', space, before: 0 };
    const { capacity } = await act(buyer, latest);
    assert.equal(capacity.eventsLeft, 4096 - boundary);
    assert.equal(capacity.canFund, boundary === 4093);
    const fund = await packet(buyer, {
      op: 'fund', space, agreement, amount: offer.quote.buyerTotal, currency: 'USD', payee: seller.address,
    });
    const refusal = { ok: false, error: 'LIMIT' };
    if (boundary === 4094) {
      for (const mcp of [false, true]) {
        assert.deepEqual(await submit(service.origin, fund, mcp, 429), refusal);
      }
      const deal = await act(seller, { op: 'deal', space }, true);
      assert.equal(deal.funding, null);
      assert.equal(deal.pending, null);
      assert.equal((await act(buyer, latest)).events.at(-1).seq, boundary);
      return;
    }
    assert.ok((await submit(service.origin, fund, true)).ok);
    assert.ok((await act(buyer, latest)).capacity.reserved);
    await service.close();
    const { origin } = await service.reopen();
    const competing = await packet(buyer, { op: 'say', space, text: 'A' });
    assert.deepEqual(await submit(origin, competing, false, 429), refusal);
    const file = await packet(seller, {
      op: 'put', space, file: newId(), base: 0, name: 'sample.bin',
      content: Buffer.alloc(1024 * 1024, 65).toString('base64'),
    });
    const saved = await submit(origin, file, true);
    assert.equal(saved.result.seq, 4096);
    const final = await submit(origin, await packet(buyer, latest));
    assert.equal(final.result.capacity.reserved, false);
    assert.equal(final.result.capacity.spaceBytesLeft, 63 * 1024 * 1024);
  });
}
