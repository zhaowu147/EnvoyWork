import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementBytes, digest, newId, quote } from '../../protocol/client.mjs';
import { audit, get, grant, history, invitation, receipt, say } from './support.mjs';
import { deal, offer, ref, rules, simulated, upload } from './simulation.mjs';

const denied = { code: 'DENIED' };
const conflict = { code: 'CONFLICT' };
const limit = { code: 'LIMIT' };

test('negotiation has no coverage and only direct participants can approve the current exact terms', async t => {
  const { buyer, seller, agent, reviewer, other, provider, ledger, call, room, reopen } = await simulated(t);
  await assert.rejects(call(buyer, invitation), { code: 'INVALID' });
  const waiting = await call(seller, { ...invitation, rules, role: 'seller' });
  await assert.rejects(call(seller, deal(waiting.space)), denied);
  await assert.rejects(call(buyer, { op: 'request', creator: seller.address, space: waiting.space, rules: 'trade-3.1' }), denied);
  await call(seller, { op: 'close', space: waiting.space });
  const space = await room('seller');
  const read = deal(space);
  const initial = {
    space, buyer: buyer.address, seller: seller.address, ledger, phase: 'negotiation', offer: null,
    approved: [], delivery: null, accepted: null, paused: [], cancellation: null,
    pending: null, funding: null, settlement: null,
  };
  assert.deepEqual(await call(buyer, read), initial);
  await assert.rejects(call(other, read), denied);
  await call(buyer, grant(space, agent));
  const as = { as: buyer.address };
  assert.deepEqual(await call(agent, read, as), initial);
  const draft = ref(await call(agent, upload(space, 'Draft A'), as));
  const proposal = { ...offer(space), terms: '', files: [draft] };
  for (const who of [reviewer, other]) await assert.rejects(call(who, proposal), denied);
  await assert.rejects(call(agent, proposal, as), denied);
  await assert.rejects(call(seller, { ...proposal, files: [{ ...draft, file: newId() }] }), { code: 'NOT_FOUND' });
  await assert.rejects(call(seller, { ...proposal, files: [{ ...draft, digest: '0'.repeat(64) }] }), conflict);
  const { seq } = await call(seller, proposal);
  const agreement = await digest(agreementBytes({
    provider, ledger, buyer: buyer.address, seller: seller.address, seq, action: proposal,
  }));
  const first = { seq, actor: seller.address, agreement, action: proposal, quote: quote(proposal) };
  assert.deepEqual(await call(seller, read), { ...initial, offer: first });
  const approve = { op: 'approve', space, agreement };
  await call(buyer, approve);
  await assert.rejects(call(buyer, approve), conflict);
  await assert.rejects(call(agent, approve, as), denied);
  await assert.rejects(call(seller, proposal), conflict);
  const terms = '  Revised wording.\n';
  await call(buyer, { ...proposal, terms, base: seq });
  reopen();
  const revised = await call(reviewer, read);
  assert.deepEqual(revised.approved, []);
  assert.notEqual(revised.offer.agreement, agreement);
  await assert.rejects(call(seller, approve), conflict);
  const basis = { space, agreement: revised.offer.agreement };
  await call(buyer, { ...approve, ...basis });
  await call(buyer, say(space, 'A private payment was reported.'));
  const fund = { ...basis, op: 'fund', currency: 'USD', amount: 101100, payee: seller.address };
  await assert.rejects(call(buyer, fund), conflict);
  await call(seller, { ...approve, ...basis });
  for (const change of [{ amount: 100000 }, { payee: other.address }, { currency: 'CNY' }]) {
    await assert.rejects(call(buyer, { ...fund, ...change }), conflict);
  }
  await assert.rejects(call(seller, fund), denied);
  await assert.rejects(call(agent, fund, as), denied);
  await assert.rejects(call(seller, { ...basis, op: 'deliver', base: 0, files: [], note: 'Ready' }), conflict);
  const events = (await call(buyer, history(space))).events;
  assert.equal(events.find(e => e.op === 'put').data.phase, 'negotiation');
  assert.deepEqual(events.find(e => e.seq === seq).data.quote, first.quote);
  assert.equal(events.filter(e => e.op === 'offer').at(-1).data.terms, terms);
  assert.equal((await call(reviewer, audit(space))).entries[0].op, 'deal');
  await call(seller, { op: 'close', space });
  await assert.rejects(call(agent, read, as), denied);
  await assert.rejects(call(buyer, fund), conflict);
  assert.equal((await call(reviewer, read)).phase, 'negotiation');
});

test('only covered revisions support delivery, acceptance locks a correction and release is separately authorized', async t => {
  const { call, approved, buyer, seller, agent, reviewer, prepare, run, reopen } = await simulated(t);
  const { space, basis, fund } = await approved();
  const draft = ref(await call(buyer, upload(space, 'Private receipt')));
  await call(seller, grant(space, agent));
  const as = { as: seller.address };
  const signed = await prepare(buyer, fund);
  const ack = run(signed);
  assert.deepEqual(run(signed), ack);
  const funded = await call(reviewer, deal(space));
  assert.equal(funded.phase, 'funded');
  assert.equal(funded.funding.amount, 100000);
  assert.equal(funded.funding.quote.buyerTotal, 101100);
  assert.equal(funded.funding.quote.sellerNet, 98900);
  assert.equal(funded.pending, null);
  assert.deepEqual(await call(buyer, receipt(space, signed.rid)), ack);
  await assert.rejects(call(buyer, fund), conflict);
  await assert.rejects(call(seller, { op: 'close', space }), conflict);
  await assert.rejects(call(seller, { ...offer(space), base: funded.offer.seq }), conflict);
  const deliver = { ...basis, op: 'deliver', files: [draft], note: '', base: 0 };
  await assert.rejects(call(seller, deliver), conflict);
  const first = ref(await call(agent, upload(space, 'Garden', draft.file, 1), as));
  const send = { ...deliver, files: [first] };
  await assert.rejects(call(agent, send, as), denied);
  await assert.rejects(call(buyer, send), denied);
  const v1 = await call(seller, send);
  const next = ref(await call(seller, upload(space, 'Garden guide', draft.file, 2)));
  await assert.rejects(call(seller, { ...send, files: [next] }), conflict);
  const redeliver = { ...send, files: [next], base: v1.seq };
  const v2 = await call(seller, redeliver);
  const accept = { ...basis, op: 'accept', delivery: v2.seq };
  const release = { ...accept, op: 'release', amount: 98900, currency: 'USD', payee: seller.address };
  await assert.rejects(call(buyer, { ...accept, delivery: v1.seq }), conflict);
  await assert.rejects(call(buyer, release), conflict);
  await call(buyer, accept);
  reopen();
  const accepted = await call(buyer, deal(space));
  assert.equal(accepted.accepted, v2.seq);
  assert.equal(accepted.settlement, null);
  assert.equal(accepted.phase, 'funded');
  await assert.rejects(call(seller, { ...redeliver, base: v2.seq }), conflict);
  await assert.rejects(call(seller, release), denied);
  for (const wrong of [{ amount: 100000 }, { currency: 'EUR' }, { delivery: v1.seq }, { payee: buyer.address }]) {
    await assert.rejects(call(buyer, { ...release, ...wrong }), conflict);
  }
  const packet = await prepare(buyer, release);
  const done = run(packet);
  reopen();
  assert.deepEqual(run(packet), done);
  const final = await call(buyer, deal(space));
  assert.equal(final.phase, 'released');
  assert.equal(final.settlement.delivery, v2.seq);
  assert.notEqual(final.settlement.reference, final.funding.reference);
  for (const action of [release, say(space, 'Late'), upload(space, 'Late'), grant(space, agent)]) {
    await assert.rejects(call(buyer, action), conflict);
  }
  await call(seller, { op: 'revoke', space, agent: agent.address });
  await call(buyer, { op: 'close', space });
  reopen();
  assert.deepEqual(await call(reviewer, deal(space)), final);
  const events = (await call(reviewer, history(space))).events;
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data), [final.funding, final.settlement]);
  assert.deepEqual(events.filter(e => e.op === 'put').map(e => e.data.phase), ['negotiation', 'funded', 'funded']);
  assert.equal(events.some(e => Object.hasOwn(e.data, 'content')), false);
  assert.equal((await call(reviewer, get(space, draft.file, 2))).digest, first.digest);
});

test('each hold is independent and the other owner may confirm a precise, full refund under a pause', async t => {
  const { call, approved, buyer, seller, reviewer, reopen } = await simulated(t);
  const { space, basis, fund, quote } = await approved('seller', {
    amount: 10851, currency: 'EUR', plan: 'flat', escrowBps: 3333, platformBps: 7525,
    payment: 'card', payout: 'fast',
  });
  assert.deepEqual(Object.values(quote), [500, 200, 109, 54, 167, 151, 11278, 10415]);
  await call(buyer, fund);
  const action = op => ({ ...basis, op });
  const send = { ...action('deliver'), files: [], base: 0, note: 'Done' };
  const delivery = (await call(seller, send)).seq;
  const accept = { ...action('accept'), delivery };
  await call(seller, action('pause'));
  await assert.rejects(call(buyer, action('resume')), denied);
  await call(buyer, action('pause'));
  await call(seller, action('resume'));
  await call(seller, say(space, 'Resolve this together.'));
  await assert.rejects(call(seller, { ...send, base: delivery }), conflict);
  await assert.rejects(call(buyer, accept), conflict);
  await call(buyer, action('resume'));
  await call(buyer, accept);
  const request = (await call(seller, action('cancel'))).seq;
  const withdraw = { ...action('withdraw'), request };
  await assert.rejects(call(buyer, withdraw), denied);
  await assert.rejects(call(buyer, { ...action('release'), delivery, amount: quote.sellerNet,
    payee: seller.address, currency: 'EUR' }), conflict);
  await call(seller, withdraw);
  const newer = (await call(seller, action('cancel'))).seq;
  await assert.rejects(call(seller, withdraw), conflict);
  await call(seller, action('pause'));
  const refund = { ...action('refund'), request: newer, amount: 11278, currency: 'EUR', payee: buyer.address };
  await assert.rejects(call(seller, refund), denied);
  for (const change of [{ request }, { amount: 10851 }, { payee: seller.address }, { currency: 'USD' }]) {
    await assert.rejects(call(buyer, { ...refund, ...change }), conflict);
  }
  await call(buyer, refund);
  reopen();
  const end = await call(reviewer, deal(space));
  assert.equal(end.phase, 'refunded');
  assert.equal(end.settlement.op, 'refund');
  assert.equal(end.settlement.quote.buyerTotal, fund.amount);
  assert.equal(end.settlement.amount, 10851);
  assert.equal(end.cancellation, null);
  assert.deepEqual(end.paused, []);
  await assert.rejects(call(buyer, refund), conflict);
  await call(seller, { op: 'close', space });
});

test('all negotiation versions share the four MiB allowance and never count as a formal delivery', async t => {
  const { buyer, seller, call, approved } = await simulated(t);
  const { fund, space } = await approved();
  const file = newId();
  for (let base = 0; base < 4; base++) await call(buyer, upload(space, Buffer.alloc(1024 ** 2, base), file, base));
  await assert.rejects(call(seller, upload(space, 'a')), limit);
  await call(buyer, fund);
  assert.equal((await call(seller, upload(space, 'a', file, 4))).version, 5);
});
