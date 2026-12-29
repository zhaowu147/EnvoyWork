import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openEscrow } from '../../escrow/index.mjs';
import { agreementBytes, allocation35, answerWindowMs, digest } from '../../protocol/client.mjs';
import { openStore } from '../index.mjs';
import { funded } from './case-support.mjs';
import { deal, offer, ref, simulated, upload } from './simulation.mjs';
import { grant, history, list, receipt } from './support.mjs';

const conflict = { code: 'CONFLICT' };
const denied = { code: 'DENIED' };
const invalid = { code: 'INVALID' };
const unavailable = { code: 'UNAVAILABLE' };
const fixture = t => simulated(t, { single: true });
const decision = (item, answer = 0, evidence = [4]) => ({
  ...item, op: 'decide', answer, evidence, sellerBps: 6000, reason: 'Part of the agreed text is missing.',
});
const reply = item => ({ ...item, op: 'answer', reason: 'Please compare both revisions.', evidence: [] });

function execute(state) {
  const { space, buyer, seller, offer, dispute } = state;
  const { seq, sellerBps } = dispute.ruling;
  const { buyerReturn, sellerReturn } = allocation35(offer.action, sellerBps);
  return { op: 'execute', space, agreement: offer.agreement, case: dispute.seq, decision: seq,
    sellerBps, currency: offer.action.currency, buyer, seller, buyerReturn, sellerReturn };
}

// Inject a disk fault only into a stopped, synthetic trade database.
function damage(site, statement) {
  site.close();
  const db = new DatabaseSync(join(site.config.dir, 'trade.sqlite'));
  try { db.exec(statement); } finally { db.close(); }
  site.reopen();
}

test('both stores and signed agreements require the exact rules and parties across restarts', async t => {
  const site = await fixture(t);
  const old = await simulated(t, { disputes: true });
  const { call, config, buyer, seller, arbitrator, provider, ledger } = site;
  const options = { ...config, mode: 'existing' };
  site.close();
  old.close();
  for (const missing of ['arbitrator', 'escrowDir']) {
    assert.throws(() => openStore({ ...options, [missing]: undefined }), invalid);
  }
  assert.throws(() => openStore({ ...options, rules: undefined }), unavailable);
  assert.throws(() => openStore({ ...options, rules: 'trade-3.3' }), invalid);
  assert.throws(() => openStore({ ...options, escrowDir: old.config.escrowDir }), unavailable);
  assert.throws(() => openStore({ ...old.config, rules: config.rules, mode: 'existing' }), unavailable);
  site.reopen();
  old.reopen();
  const order = await old.approved();
  for (const action of [{ op: 'recent', space: order.space, before: 0 },
    { op: 'refer', space: order.space, seqs: [1], files: [] }, decision({ ...order.basis, case: 4 })]) {
    await assert.rejects(old.call(old.buyer, action), invalid);
  }
  assert.equal(Object.hasOwn((await old.call(old.buyer, list())).spaces[0], 'activity'), false);
  const space = await site.room('seller');
  const action = offer(space);
  const { seq } = await call(seller, action);
  const terms = { provider, ledger, buyer: buyer.address, seller: seller.address, arbitrator: arbitrator.address, action, seq };
  const prior = await digest(agreementBytes(terms));
  const current = await digest(agreementBytes({ ...terms, rules: config.rules }));
  assert.notEqual(prior, current);
  assert.equal((await call(buyer, deal(space))).offer.agreement, current);
  await assert.rejects(call(buyer, { op: 'approve', space, agreement: prior }), conflict);
  for (const action of [
    { op: 'mediate', reason: 'Old proposal.', evidence: [seq], sellerBps: 5000 },
    { op: 'respond', reason: 'Old reply.', agree: true, proposal: 7 },
    { op: 'deposit', amount: 100, currency: 'USD', proposal: 7, payer: buyer.address },
    { op: 'rule', reason: 'Old ruling.', proposal: 7, evidence: [seq], sellerBps: 0 },
  ]) await assert.rejects(call(buyer, { space, agreement: current, case: 5, ...action }), invalid);
});

test('absence permits a ruling only at the recorded deadline and never grants consent', async t => {
  const site = await fixture(t);
  const { buyer, seller, arbitrator, call, reopen } = site;
  const { space, basis, challenge, read } = await funded(site, 'seller');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const opened = await call(seller, challenge);
  const item = { ...basis, case: opened.seq };
  const step = async () => (await call(buyer, list())).spaces[0].activity;
  const entry = (await call(buyer, history(space))).events.at(-1);
  const deadline = entry.at + answerWindowMs;
  assert.equal(deadline, now + 72 * 60 * 60 * 1000);
  assert.equal(entry.data.answerDue, deadline);
  assert.deepEqual((await read()).dispute, {
    seq: opened.seq, actor: seller.address, delivery: 0, reason: challenge.reason, evidence: [4],
    retracted: false, answerDue: deadline, answer: null, ruling: null,
  });
  now = deadline - 1;
  reopen();
  const signed = await site.prepare(arbitrator, decision(item));
  assert.throws(() => site.run(signed), conflict);
  assert.deepEqual(await step(), { at: entry.at, phase: 'funded', step: 'answer', who: 'buyer' });
  now++;
  assert.deepEqual(await step(), { at: entry.at, phase: 'funded', step: 'decision', who: 'arbitrator' });
  assert.equal((await read()).dispute.ruling, null);
  const result = site.run(signed);
  assert.deepEqual(site.run(signed), result);
  assert.deepEqual(await call(arbitrator, receipt(space, signed.rid)), result);
  const state = await read();
  assert.equal(state.dispute.ruling.answer, 0);
  assert.equal(state.pending, null);
  assert.equal(state.settlement, null);
  await assert.rejects(call(buyer, reply(item)), conflict);
  await assert.rejects(call(arbitrator, decision(item)), conflict);
  await assert.rejects(call(seller, { ...item, op: 'retract' }), conflict);
  await assert.rejects(call(seller, { ...challenge, base: item.case }), conflict);
  await call(buyer, execute(state));
  assert.equal((await read()).settlement.delivery, 0);
});

test('a late reply racing a prepared ruling wins when recorded first, even after a retraction and restart', async t => {
  const site = await fixture(t);
  const { buyer, seller, call, arbitrator } = site;
  const { challenge, basis, read } = await funded(site);
  await call(seller, { ...basis, op: 'pause' });
  const first = await call(buyer, challenge);
  await call(buyer, { ...basis, op: 'retract', case: first.seq });
  assert.deepEqual((await read()).paused, [seller.address]);
  const next = await call(buyer, { ...challenge, base: first.seq });
  const item = { ...basis, case: next.seq };
  const late = (await read()).dispute.answerDue + 1;
  t.mock.method(Date, 'now', () => late);
  const stale = await site.prepare(arbitrator, decision(item));
  const answer = await call(seller, reply(item));
  site.reopen();
  assert.throws(() => site.run(stale), conflict);
  await assert.rejects(call(seller, reply(item)), conflict);
  await assert.rejects(call(arbitrator, decision(item, answer.seq - 1)), conflict);
  await call(arbitrator, decision(item, answer.seq));
  assert.equal((await read()).dispute.ruling.answer, answer.seq);
  const { seq: request } = await call(seller, { ...basis, op: 'cancel' });
  await call(buyer, { ...basis, op: 'refund', request, amount: 10200, payee: buyer.address, currency: 'USD' });
  const end = await read();
  assert.equal(end.phase, 'refunded');
  assert.equal(end.settlement.amount, 10000);
  assert.equal(end.settlement.quote.buyerTotal, 10200);
  assert.equal(Object.hasOwn(end.settlement, 'allocation'), false);
  await assert.rejects(call(buyer, execute(end)), conflict);
});

test('the human must cite the approved revision and the actual challenged delivery, never a substitute', async t => {
  const site = await fixture(t);
  const { call, buyer, seller, agent, reviewer, arbitrator } = site;
  const space = await site.room();
  const sample = await call(buyer, upload(space, 'Use this format.'));
  const prior = await call(seller, offer(space));
  const revised = await call(buyer, { ...offer(space), amount: 10000, base: prior.seq, files: [ref(sample)] });
  const state = await call(seller, deal(space));
  const basis = { space, agreement: state.offer.agreement };
  for (const owner of [buyer, seller]) await call(owner, { ...basis, op: 'approve' });
  await call(buyer, { ...basis, op: 'fund', amount: 10200, payee: seller.address, currency: 'USD' });
  const first = await call(seller, upload(space, 'Part one.'));
  const sent = await call(seller, { ...basis, op: 'deliver', base: 0, files: [ref(first)], note: '' });
  const last = await call(seller, upload(space, 'Part two.', first.file, 1));
  const actual = await call(seller, { ...basis, op: 'deliver', base: sent.seq, files: [ref(last)], note: '' });
  await call(buyer, { ...basis, op: 'accept', delivery: actual.seq });
  await call(buyer, grant(space, agent));
  const opened = await call(buyer, { ...basis, op: 'challenge', base: 0, delivery: actual.seq,
    reason: 'Compare the sample.', evidence: [sample.seq] });
  const item = { ...basis, case: opened.seq };
  await assert.rejects(call(buyer, reply(item)), denied);
  const answer = await call(seller, reply(item));
  const valid = decision(item, answer.seq, [revised.seq, actual.seq]);
  for (const evidence of [[prior.seq, actual.seq], [revised.seq, sent.seq], [revised.seq, last.seq],
    [...valid.evidence, 2], [...valid.evidence, 99999]]) {
    await assert.rejects(call(arbitrator, { ...valid, evidence }), conflict);
  }
  for (const person of [buyer, seller, reviewer]) await assert.rejects(call(person, valid), denied);
  await assert.rejects(call(agent, valid, { as: buyer.address }), denied);
  await call(arbitrator, valid);
  const action = execute(await call(seller, deal(space)));
  for (const person of [arbitrator, reviewer]) await assert.rejects(call(person, action), denied);
  await assert.rejects(call(agent, action, { as: buyer.address }), denied);
  for (const change of [{ sellerReturn: 5881 }, { buyerReturn: 4079 }, { sellerBps: 5000 },
    { buyer: seller.address }, { seller: buyer.address }, { decision: action.decision + 1 }, { decline: 3 }]) {
    await assert.rejects(call(seller, { ...action, ...change }), conflict);
  }
  const old = await call(buyer, { ...basis, op: 'cancel' });
  await call(buyer, { ...basis, op: 'withdraw', request: old.seq });
  const current = await call(buyer, { ...basis, op: 'cancel' });
  assert.equal((await call(seller, list())).spaces[0].activity.step, 'execution');
  await assert.rejects(call(seller, action), conflict);
  await assert.rejects(call(seller, { ...action, decline: old.seq }), conflict);
  await assert.rejects(call(buyer, { ...action, decline: current.seq }), denied);
  const packet = await site.prepare(seller, { ...action, decline: current.seq });
  damage(site, "CREATE TRIGGER interrupt BEFORE INSERT ON events WHEN NEW.op='settled' BEGIN SELECT RAISE(ABORT,'stop'); END");
  const recorded = site.run(packet);
  const waiting = await call(buyer, deal(space));
  assert.equal(waiting.cancellation, null);
  assert.equal(waiting.pending.op, 'execute');
  assert.equal(waiting.settlement, null);
  site.close();
  const ledger = openEscrow({ dir: site.config.escrowDir, provider: site.provider, mode: 'existing',
    arbitrator: arbitrator.address, rules: site.config.rules });
  let posted;
  try { posted = ledger.lookup(waiting.pending.reference); } finally { ledger.close(); }
  assert.deepEqual([posted.allocation.buyerReturn, posted.allocation.sellerReturn], [4080, 5880]);
  assert.equal(posted.delivery, actual.seq);
  for (const key of ['proposal', 'buyerDeposit', 'sellerDeposit', 'decline']) assert.equal(Object.hasOwn(posted, key), false);
  damage(site, 'DROP TRIGGER interrupt');
  assert.deepEqual(site.run(packet), recorded);
  assert.deepEqual(await call(seller, receipt(space, packet.rid)), recorded);
  const retry = { op: 'reconcile', space, target: posted.reference };
  await call(buyer, retry);
  site.reopen();
  assert.deepEqual((await call(seller, deal(space))).settlement, posted);
  await assert.rejects(call(seller, retry), conflict);
  await assert.rejects(call(buyer, action), conflict);
  const events = (await call(buyer, history(space))).events;
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data.op), ['fund', 'execute']);
  assert.equal(events.filter(e => e.op === 'decide').length, 1);
});

test('the ruling rechecks immutable bytes even when a file is only indirectly cited', async t => {
  for (const stage of ['negotiation', 'funded']) {
    const site = await fixture(t);
    const { call, buyer, seller, arbitrator } = site;
    const space = await site.room();
    const file = await call(buyer, upload(space, 'Original format.'));
    const agreed = await call(seller, { ...offer(space), files: [ref(file)] });
    const { offer: terms } = await call(buyer, deal(space));
    const basis = { space, agreement: terms.agreement };
    for (const person of [buyer, seller]) await call(person, { ...basis, op: 'approve' });
    await call(buyer, { ...basis, op: 'fund', amount: terms.quote.buyerTotal, currency: 'USD', payee: seller.address });
    const delivered = await call(seller, upload(space, 'Original work.'));
    const sent = await call(seller, { ...basis, op: 'deliver', note: '', files: [ref(delivered)], base: 0 });
    const opened = await call(seller, { ...basis, op: 'challenge', base: 0, delivery: sent.seq,
      reason: 'Compare both versions.', evidence: [] });
    const item = { ...basis, case: opened.seq };
    const answer = await call(buyer, reply(item));
    const target = stage === 'negotiation' ? file : delivered;
    damage(site, 'UPDATE revisions SET content=zeroblob(length(content)) WHERE seq=' + target.seq);
    await assert.rejects(call(arbitrator, decision(item, answer.seq, [agreed.seq, sent.seq])), unavailable);
    assert.equal((await call(seller, deal(space))).dispute.ruling, null);
  }
});
