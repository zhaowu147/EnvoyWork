// Only the source launcher copies this driver next to a verified release.
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exercise, fund, inspect, measure, openRoom, operator, pages, quote,
  readOriginals, reopen, report, save, translations, work } from './review.mjs';
import { refuseOpen } from './wire.mjs';

const list = { op: 'list', after: '' };
const empty = { spaces: [], next: null };

async function checkIsolation(ctx, other) {
  const { host, space } = ctx;
  const deal = { op: 'deal', space };
  const before = await ctx.snapshot();
  assert.deepEqual(await host.arbitrator.act(deal), before);
  assert.deepEqual(await host.reviewer.act(deal), before);
  for (const role of ['arbitrator', 'reviewer']) {
    // These packets have the right provider and a valid signature. The
    // signing person has inspection rights only at the other operator.
    const localPacket = action => other[role].packet(action, {}, host.provider);
    assert.deepEqual(await host.wire.send(await localPacket(list), 'mcp'), empty);
    for (const action of [deal, { op: 'history', space, after: 0 }, { op: 'audit', space, after: 0 }]) {
      await host.wire.send(await localPacket(action), 'http', ['DENIED']);
      report.foreignRefusals++;
    }
  }
  assert.deepEqual(await ctx.snapshot(), before);
}

async function refer(host, role) {
  const ctx = await openRoom(host, role);
  await fund(ctx);
  await translations(ctx);
  const challenge = { op: 'challenge', ...ctx.base, base: 0, delivery: ctx.delivery,
    reason: 'Please check the missing access instructions.', evidence: ctx.evidence };
  const { seq } = await host.buyer.act(challenge);
  assert.equal((await ctx.snapshot()).dispute.seq, seq);
  await readOriginals(host.arbitrator, ctx);
  return ctx;
}

async function disconnected(origin) {
  await assert.rejects(fetch(origin + '/v1/provider', {
    redirect: 'error', signal: AbortSignal.timeout(2000),
  }), error => error.cause?.code === 'ECONNREFUSED');
  report.stoppedChecks++;
}

async function run(client, openEscrow) {
  Object.assign(report, { localOnly: true, operators: 0, stoppedChecks: 0, foreignRefusals: 0,
    copyBytes: 0, offlineCopies: 0, offlineReceipts: 0 });
  report.phase = 'independent_start';
  const owners = { buyer: await client.generateIdentity(), seller: await client.generateIdentity() };
  const dir = join(work, 'participant');
  const key = join(dir, 'buyer.key');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(key, JSON.stringify(owners.buyer), { mode: 0o600, flag: 'wx' });
  const a = await operator(client, 'first', owners);
  const b = await operator(client, 'second', owners);
  try {
    await a.start();
    await b.start();
    assert.notEqual(a.site.origin, b.site.origin);
    assert.equal(new Set([a.provider, b.provider, a.ledger, b.ledger]).size, 4);
    assert.equal(new Set([a.reviewer, b.reviewer, a.arbitrator, b.arbitrator, a.buyer, a.seller]
      .map(actor => actor.address)).size, 6);
    assert.equal(a.buyer.address, b.buyer.address);
    assert.equal(a.seller.address, b.seller.address);
    report.operators = 2;
    await b.wire.send(await a.buyer.packet(list), 'mcp', ['INVALID']);
    await a.wire.send(await b.seller.packet(list), 'http', ['INVALID']);

    report.phase = 'first_referral';
    const first = await refer(a, 'buyer');
    await checkIsolation(first, b);
    const held = await first.snapshot();
    const record = await pages(a.buyer, 'history', first.space);
    assert.equal(held.phase, 'funded');
    assert.equal(held.settlement, null);
    const firstCopy = save(dir, key, first, 'first', [first.held], 'http');
    const firstOrigin = a.site.origin;
    await a.stop();
    await disconnected(firstOrigin);

    report.phase = 'second_without_first';
    assert.deepEqual(await b.buyer.act(list), empty);
    assert.deepEqual(await b.seller.act(list), empty);
    await b.buyer.refuse({ op: 'deal', space: first.space }, 'NOT_FOUND');
    const second = await refer(b, 'seller');
    assert.notEqual(second.space, first.space);
    assert.notEqual(second.agreement, first.agreement);
    await checkIsolation(second, a);
    const { base, space, delivery } = second;
    const dispute = (await second.snapshot()).dispute;
    await b.buyer.act({ op: 'retract', ...base, case: dispute.seq });
    await b.buyer.act({ op: 'accept', ...base, delivery });
    const accepted = await second.snapshot();
    assert.equal(accepted.accepted, delivery);
    assert.equal(accepted.settlement, null);
    await b.buyer.act({ op: 'release', ...base, delivery, payee: b.seller.address,
      currency: 'USD', amount: quote.sellerNet });
    const result = await second.snapshot();
    assert.equal(result.pending, null);
    assert.equal(result.phase, 'released');
    const paid = result.settlement;
    assert.match(paid.reference, /^[a-f0-9]{32}$/);
    assert.notEqual(paid.reference, second.held.reference);
    assert.deepEqual(paid, { ...second.held, op: 'release', reference: paid.reference, delivery, at: paid.at });
    await b.seller.act({ op: 'close', space });
    const secondCopy = save(dir, key, second, 'second', [second.held, paid], 'mcp');
    await disconnected(firstOrigin);
    const secondOrigin = b.site.origin;
    await b.stop();
    await disconnected(secondOrigin);

    report.phase = 'offline_review';
    unlinkSync(key);
    reopen(dir, firstCopy);
    reopen(dir, secondCopy);
    inspect(a, openEscrow, [first.held]);
    inspect(b, openEscrow, [second.held, paid]);
    report.phase = 'original_pins';
    refuseOpen(a.dir, a.reviewer.address, ['UNAVAILABLE', 'CONFLICT', 'DENIED', 'INVALID'],
      b.escrow, a.arbitrator.address);
    await a.start();
    assert.deepEqual(await first.snapshot(), held);
    assert.deepEqual(await pages(a.buyer, 'history', first.space), record);
    await a.buyer.refuse({ op: 'deal', space }, 'NOT_FOUND');
    assert.deepEqual((await a.buyer.act(list)).spaces.map(row => row.space), [first.space]);
    await a.stop();
    measure(a);
    measure(b);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
}

if (import.meta.main && process.argv[2] === '--isolated') await exercise(run);
