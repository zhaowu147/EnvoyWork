import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openEscrow } from '../../escrow/index.mjs';
import { grant, history, receipt, say } from './support.mjs';
import { upload } from './simulation.mjs';
import { deposit, execute, fixture, funded, propose, respond, ruling } from './case-support.mjs';

const denied = { code: 'DENIED' };
const conflict = { code: 'CONFLICT' };
const unavailable = { code: 'UNAVAILABLE' };
const limit = { code: 'LIMIT' };

// Only a stopped, disposable trade store receives the failure trigger.
function offlineSql(site, statement) {
  site.close();
  const db = new DatabaseSync(join(site.config.dir, 'trade.sqlite'));
  try { db.exec(statement); } finally { db.close(); }
  site.reopen();
}

async function responses(site, order, agree) {
  const item = await propose(site, order);
  await site.call(site.buyer, respond(item, agree));
  await site.call(site.seller, respond(item, true));
  return item;
}

test('declining the precise opposing cancellation commits atomically with an execution and survives an outage', async t => {
  const site = await fixture(t);
  const { call, buyer, seller, config, prepare, run, reopen } = site;
  const order = await funded(site);
  const { read, basis, space } = order;
  await responses(site, order, true);
  const action = execute(await read());
  await assert.rejects(call(seller, { ...action, decline: 1 }), conflict);
  const cancel = { ...basis, op: 'cancel' };
  const old = await call(buyer, cancel);
  await call(buyer, { ...basis, op: 'withdraw', request: old.seq });
  const current = await call(buyer, cancel);
  const decline = { ...action, decline: current.seq };
  await assert.rejects(call(seller, action), conflict);
  await assert.rejects(call(buyer, decline), denied);
  await assert.rejects(call(seller, { ...decline, decline: old.seq }), conflict);
  await assert.rejects(call(seller, { ...decline, sellerReturn: 0 }), conflict);
  const signed = await prepare(seller, decline);
  offlineSql(site, "CREATE TRIGGER stop BEFORE INSERT ON events WHEN NEW.op='execute' BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(() => run(signed), unavailable);
  assert.equal((await read()).cancellation.seq, current.seq);
  assert.equal((await read()).pending, null);
  offlineSql(site, 'DROP TRIGGER stop');
  const path = config.escrowDir + '-offline';
  renameSync(config.escrowDir, path);
  let pending, written;
  try {
    written = run(signed);
    assert.deepEqual(await call(seller, receipt(space, signed.rid)), written);
    const state = await read();
    assert.equal(state.cancellation, null);
    assert.equal(state.phase, 'funded');
    pending = state.pending;
    assert.deepEqual(pending, { reference: pending.reference, op: 'execute', seq: written.seq });
    const event = (await call(buyer, history(space))).events.at(-1);
    assert.equal(event.data.decline, current.seq);
    assert.equal(event.actor, seller.address);
    await assert.rejects(call(buyer, cancel), conflict);
    await assert.rejects(call(seller, { ...basis, op: 'refund', amount: 10200, currency: 'USD',
      payee: buyer.address, request: current.seq }), conflict);
  } finally { renameSync(path, config.escrowDir); }
  reopen();
  assert.deepEqual(run(signed), written);
  assert.deepEqual((await read()).pending, pending);
  const retry = await prepare(buyer, { op: 'reconcile', space, target: pending.reference });
  const recovered = run(retry);
  reopen();
  assert.deepEqual(run(retry), recovered);
  const final = await read();
  assert.equal(final.phase, 'resolved');
  assert.equal(final.settlement.reference, pending.reference);
  assert.equal(Object.hasOwn(final.settlement, 'decline'), false);
  const confirmed = (await call(buyer, history(space))).events.filter(e => e.op === 'settled');
  assert.equal(confirmed.length, 2);
  assert.equal(confirmed.at(-1).actor, seller.address);
});

test('a single confirmed advance returns to its payer on a joint refund, including after a lost local confirmation', async t => {
  const site = await fixture(t);
  const { buyer, seller, arbitrator, call, prepare, run, reopen, provider, config } = site;
  for (const payer of [buyer, seller]) {
    const order = await funded(site, payer === seller ? 'seller' : 'buyer');
    const { read, basis, space } = order;
    const item = await responses(site, order, false);
    const signed = await prepare(payer, deposit(item, payer));
    offlineSql(site, "CREATE TRIGGER stop BEFORE INSERT ON events WHEN NEW.op='settled' BEGIN SELECT RAISE(ABORT,'stop'); END");
    const saved = run(signed);
    const waiting = await read();
    assert.equal(waiting.dispute.deposits.length, 0);
    assert.deepEqual(waiting.pending, { op: 'deposit', payer: payer.address, seq: saved.seq, reference: waiting.pending.reference });
    await assert.rejects(call(arbitrator, ruling(item)), conflict);
    await assert.rejects(call(seller, { ...basis, op: 'cancel' }), conflict);
    site.close();
    const ledger = openEscrow({ dir: config.escrowDir, mode: 'existing', provider, arbitrator: arbitrator.address });
    let posted;
    try { posted = ledger.lookup(waiting.pending.reference); } finally { ledger.close(); }
    assert.equal(posted.fee, 100);
    assert.equal(posted.payer, payer.address);
    offlineSql(site, 'DROP TRIGGER stop');
    assert.deepEqual(run(signed), saved);
    assert.equal((await read()).pending.reference, posted.reference);
    await call(payer === seller ? buyer : seller, { op: 'reconcile', space, target: posted.reference });
    assert.deepEqual((await read()).dispute.deposits, [posted]);
    await assert.rejects(call(arbitrator, ruling(item)), conflict);
    const { seq: request } = await call(buyer, { ...basis, op: 'cancel' });
    const refund = { ...basis, op: 'refund', amount: 10200, currency: 'USD', payee: buyer.address, request };
    const command = await prepare(seller, refund);
    const result = run(command);
    reopen();
    assert.deepEqual(run(command), result);
    const end = await read();
    assert.equal(end.phase, 'refunded');
    assert.equal(end.settlement.delivery, null);
    assert.equal(end.settlement.buyerDeposit, payer === buyer ? 100 : 0);
    assert.equal(end.settlement.sellerDeposit, payer === seller ? 100 : 0);
    assert.equal(end.settlement.allocation.buyerReturn, payer === buyer ? 10300 : 10200);
    assert.equal(end.settlement.allocation.sellerReturn, payer === seller ? 100 : 0);
    assert.equal(end.settlement.allocation.buyerCost + end.settlement.allocation.sellerCost, 0);
    assert.deepEqual(end.dispute.deposits, [posted]);
    await assert.rejects(call(seller, refund), conflict);
    assert.equal((await call(seller, history(space))).events.filter(e => e.op === 'settled').length, 3);
  }
});

test('a joint refund may supersede an unexecuted ruling and returns both advances with no retained costs', async t => {
  const site = await fixture(t);
  const { buyer, seller, arbitrator, call } = site;
  const order = await funded(site);
  const item = await responses(site, order, false);
  for (const person of [buyer, seller]) await call(person, deposit(item, person));
  await call(arbitrator, ruling(item));
  const decision = execute(await order.read());
  const { seq: request } = await call(seller, { ...order.basis, op: 'cancel' });
  await call(buyer, { ...order.basis, op: 'refund', request, amount: order.fund.amount,
    currency: order.fund.currency, payee: buyer.address });
  const state = await order.read();
  assert.equal(state.phase, 'refunded');
  assert.equal(state.dispute.ruling.seq, decision.decision);
  assert.deepEqual([state.settlement.allocation.buyerReturn, state.settlement.allocation.sellerReturn], [10300, 100]);
  await assert.rejects(call(buyer, { ...decision, decline: request }), conflict);
});

test('the opposing owner retains a case and a full resolution path after ordinary and personal limits', async t => {
  const site = await fixture(t);
  const { buyer, seller, agent, arbitrator, call, reopen } = site;
  const { challenge, space, basis, read } = await funded(site);
  const granted = await call(seller, grant(space, agent));
  for (let i = granted.seq; i < 4096; i++) await call(buyer, say(space, 'Additional note.'));
  await assert.rejects(call(buyer, say(space, 'Limit reached.')), limit);
  let base = 0;
  for (let i = 0; i < 32; i++) {
    base = (await call(buyer, { ...challenge, base })).seq;
    await call(buyer, { ...basis, op: 'retract', case: base });
  }
  reopen();
  await assert.rejects(call(buyer, { ...challenge, base }), limit);
  const { seq } = await call(seller, { ...challenge, base });
  const item = { ...basis, case: seq };
  await call(buyer, { op: 'answer', ...item, reason: 'Please mediate.', evidence: [] });
  const proposal = await call(arbitrator, { op: 'mediate', ...item, sellerBps: 0, reason: 'Full return.', evidence: [seq] });
  const target = { ...item, proposal: proposal.seq };
  for (const person of [buyer, seller]) await call(person, respond(target, true));
  await call(seller, { op: 'revoke', space, agent: agent.address });
  await call(buyer, execute(await read()));
  assert.equal((await read()).settlement.allocation.buyerReturn, 10200);
  await call(seller, { op: 'close', space });
});

test('a corrupted file cannot become evidence or create an inspection referral', async t => {
  const site = await fixture(t);
  const { seller, buyer, call, arbitrator } = site;
  const { challenge, space } = await funded(site);
  const file = await call(seller, upload(space, 'Original bytes.'));
  offlineSql(site, 'UPDATE revisions SET content=zeroblob(length(content))');
  await assert.rejects(call(buyer, { ...challenge, evidence: [file.seq] }), unavailable);
  await assert.rejects(call(arbitrator, history(space)), denied);
});
