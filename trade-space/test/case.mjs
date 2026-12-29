// Real signed actions on a fresh provider. Expected amounts are worked out
// independently of the protocol, the simulation ledger and the trade store.
import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { elapsed, exercise, fund, inspect, measure, openRoom, operator, pages, price,
  readOriginals, report, translations } from './review.mjs';
import { loseReply, refuseOpen } from './wire.mjs';

const mutual = { buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
  keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
  buyerCost: 0, sellerCost: 0, buyerReturn: 4080, sellerReturn: 5880 };
const formal = { ...mutual, buyerCost: 60, sellerCost: 40, buyerReturn: 4120, sellerReturn: 5940 };
const refund = { buyerPrincipal: 10000, sellerPrincipal: 0, keptEscrow: 0, keptPlatform: 0,
  keptPayment: 0, keptPayout: 0, buyerRefund: 10200, sellerPayout: 0,
  buyerCost: 0, sellerCost: 0, buyerReturn: 10300, sellerReturn: 0 };

function checkAmounts(client) {
  const split = (bps, buyer, seller, ruling) => client.allocation(price, bps, buyer, seller, ruling);
  assert.deepEqual(split(6000, 0, 0, false), mutual);
  assert.deepEqual(split(6000, 100, 100, true), formal);
  assert.deepEqual(split(0, 100, 0, false), refund);
  assert.throws(() => split(6000, 100, 0, true), { code: 'INVALID' });
  for (const [bps, buyer, seller] of [[0, 10300, 0], [10000, 0, 9900]]) {
    const result = split(bps, 100, 100, true);
    assert.equal(result.buyerReturn, buyer);
    assert.equal(result.sellerReturn, seller);
    assert.equal(buyer + seller + result.keptEscrow + result.keptPlatform
      + result.keptPayment + result.keptPayout + result.buyerCost + result.sellerCost, 10400);
  }
}

async function challenge(ctx, retractFirst) {
  const { host, space, base, delivery, evidence, snapshot } = ctx;
  const { buyer, seller, agent, reviewer, arbitrator } = host;
  const request = { op: 'challenge', ...base, base: 0, delivery, evidence,
    reason: 'The second paragraph about the accessible entrance is missing from revision two.' };
  const grant = { op: 'grant', space, agent: agent.address, until: Date.now() + 600_000 };
  for (const actor of [reviewer, arbitrator]) await buyer.refuse({ ...grant, agent: actor.address });
  await buyer.act(grant);
  ctx.delegate = agent.represent(buyer.address);
  await ctx.delegate.refuse(request);
  await buyer.refuse({ ...request, delivery: ctx.versions[0].delivery }, 'CONFLICT');
  for (const seq of [ctx.application, 999999]) {
    await buyer.refuse({ ...request, evidence: [seq] }, 'CONFLICT');
  }
  await assert.rejects(buyer.packet({ ...request, evidence: [ctx.offer, ctx.offer] }), { code: 'INVALID' });
  if (retractFirst) {
    await seller.act({ op: 'pause', ...base });
    const cancellation = await buyer.act({ op: 'cancel', ...base });
    const prior = await snapshot();
    const first = await buyer.act(request);
    const retract = { op: 'retract', ...base, case: first.seq };
    await seller.refuse(retract);
    await seller.refuse({ op: 'resume', ...base }, 'CONFLICT');
    await buyer.act(retract);
    const restored = await snapshot();
    assert.equal(restored.dispute.retracted, true);
    assert.deepEqual(restored, { ...prior, dispute: restored.dispute });
    await buyer.act({ op: 'withdraw', ...base, request: cancellation.seq });
    await seller.act({ op: 'resume', ...base });
    await buyer.refuse(request, 'CONFLICT');
    request.base = first.seq;
  }
  const { seq } = await buyer.act(request);
  ctx.case = seq;
  const state = await snapshot();
  assert.deepEqual(state.dispute, { seq, actor: buyer.address, delivery, reason: request.reason,
    evidence, retracted: false, answer: null, proposal: null, responses: [], deposits: [], ruling: null });
  await seller.refuse(request, 'CONFLICT');
  await seller.refuse({ op: 'deliver', ...base, base: delivery, note: 'Another revision', files: [] }, 'CONFLICT');
  await buyer.refuse({ op: 'accept', ...base, delivery }, 'CONFLICT');
  await buyer.refuse({ op: 'release', ...base, delivery, amount: 9800,
    currency: 'USD', payee: seller.address }, 'CONFLICT');
  await seller.refuse({ op: 'pause', ...base }, 'CONFLICT');
  await buyer.refuse({ op: 'close', space }, 'CONFLICT');
  await arbitrator.refuse({ op: 'say', space, text: 'This role cannot provide instructions.' });
  await arbitrator.refuse({ op: 'audit', space, after: 0 });
  await buyer.refuse({ op: 'audit', space, after: 0 });
  const list = await arbitrator.act({ op: 'list', after: '' });
  assert.ok(list.spaces.some(row => row.space === space));
  assert.deepEqual(await arbitrator.act({ op: 'deal', space }), state);
  assert.deepEqual(await ctx.delegate.act({ op: 'deal', space }), state);
  await readOriginals(arbitrator, ctx);
  const history = await pages(arbitrator, 'history', space);
  assert.equal(history.find(event => event.seq === ctx.offer).data.agreement, ctx.agreement);
  for (const { seq, ref } of ctx.versions) {
    const event = history.find(entry => entry.seq === seq);
    assert.equal(event.op, 'put');
    assert.equal(event.data.digest, ref.digest);
    assert.equal(event.data.version, ref.version);
  }
}

async function hearing(ctx, unanimous) {
  const { host, base, space, evidence, snapshot, delegate } = ctx;
  const { buyer, seller, reviewer, arbitrator } = host;
  const current = { ...base, case: ctx.case };
  const answer = { op: 'answer', ...current, reason: 'The access details were in revision one.', evidence };
  const propose = { op: 'mediate', ...current, sellerBps: unanimous ? 6000 : 7500,
    reason: 'The revised introduction is usable. The access paragraph still needs work.', evidence };
  await arbitrator.refuse(propose, 'CONFLICT');
  await buyer.refuse(answer);
  await seller.refuse({ ...answer, case: ctx.case - 1 }, 'CONFLICT');
  const answered = await seller.act(answer);
  await seller.refuse(answer, 'CONFLICT');
  for (const actor of [buyer, reviewer, delegate]) await actor.refuse(propose);
  await assert.rejects(arbitrator.packet({ ...propose, evidence: [] }), { code: 'INVALID' });
  const packet = await arbitrator.packet(propose);
  const proposed = await host.wire.send(packet, 'mcp');
  const receipt = { op: 'receipt', space, target: packet.rid };
  assert.deepEqual(await arbitrator.act(receipt), proposed);
  await buyer.refuse(receipt, 'NOT_FOUND');
  await arbitrator.refuse(propose, 'CONFLICT');
  await buyer.refuse({ op: 'retract', ...current }, 'CONFLICT');
  const proposal = proposed.seq;
  const reference = { ...current, proposal };
  const response = { op: 'respond', ...reference, agree: unanimous,
    reason: unanimous ? 'This reflects the work I can use.' : 'The missing instructions justify a larger refund.' };
  const accept = { ...response, agree: true, reason: 'I agree to the proposed division.' };
  const deposit = { op: 'deposit', ...reference, payer: buyer.address, amount: 100, currency: 'USD' };
  const rule = { op: 'rule', ...reference, sellerBps: 6000,
    reason: 'The omitted safety detail reduces the usable portion to sixty percent.', evidence };
  await buyer.refuse({ ...response, proposal: answered.seq }, 'CONFLICT');
  await delegate.refuse(response);
  const first = await buyer.act(response);
  await buyer.refuse({ ...response, agree: !response.agree }, 'CONFLICT');
  const premature = { op: 'execute', ...current, decision: proposal, sellerBps: propose.sellerBps,
    currency: 'USD', buyer: buyer.address, seller: seller.address,
    buyerReturn: unanimous ? 4080 : 2550, sellerReturn: unanimous ? 5880 : 7350 };
  await seller.refuse(premature, 'CONFLICT');
  await buyer.refuse(deposit, 'CONFLICT');
  await arbitrator.refuse(rule, 'CONFLICT');
  assert.equal((await snapshot()).dispute.responses.length, 1);
  const second = await seller.act(accept);
  const state = await snapshot();
  assert.deepEqual(state.dispute.answer, { actor: seller.address, seq: answered.seq, reason: answer.reason, evidence });
  assert.deepEqual(state.dispute.proposal, { actor: arbitrator.address, seq: proposal, reason: propose.reason,
    sellerBps: propose.sellerBps, evidence });
  assert.deepEqual(state.dispute.responses, [
    { actor: buyer.address, seq: first.seq, agree: unanimous, reason: response.reason },
    { actor: seller.address, seq: second.seq, agree: true, reason: accept.reason },
  ]);
  assert.deepEqual(state.dispute.deposits, []);
  assert.equal(state.dispute.ruling, null);
  assert.equal(state.phase, 'funded');
  assert.equal(state.settlement, null);
  await arbitrator.refuse(rule, 'CONFLICT');
  await delegate.refuse(deposit);
  await assert.rejects(buyer.packet({ ...deposit, amount: 99 }), { code: 'INVALID' });
  if (unanimous) await buyer.refuse(deposit, 'CONFLICT');
  else {
    await seller.refuse(premature, 'CONFLICT');
    await seller.refuse(deposit);
    await buyer.refuse({ ...deposit, currency: 'EUR' }, 'CONFLICT');
  }
  Object.assign(ctx, { proposal, rule, deposit });
}

function transferReceipt(ctx, state, action) {
  const { op, payer } = action;
  assert.equal(state.pending, null);
  const related = { case: ctx.case, proposal: ctx.proposal };
  const receipt = op === 'deposit' ? state.dispute.deposits.at(-1) : state.settlement;
  const { at, reference } = receipt;
  assert.ok(Number.isSafeInteger(at) && at > 0);
  assert.match(reference, /^[a-f0-9]{32}$/);
  assert.equal(state.phase, { deposit: 'funded', refund: 'refunded', execute: 'resolved' }[op]);
  const details = op === 'deposit' ? { payer, fee: 100 } : {
    buyerDeposit: ctx.outcome === mutual ? 0 : 100,
    sellerDeposit: ctx.outcome === formal ? 100 : 0, allocation: ctx.outcome,
    ...(op === 'execute' ? { decision: action.decision, sellerBps: 6000 } : {}),
  };
  assert.deepEqual(receipt, { ...ctx.held, ...related, ...details, op, reference, at,
    delivery: op === 'refund' ? null : ctx.delivery });
  return receipt;
}

async function interrupted(ctx, actor, resolver, action, packet) {
  const { host, snapshot, space, base } = ctx;
  const before = await snapshot();
  const path = host.escrow + '-offline';
  const { op } = action;
  let command, pending;
  report.phase = op + '_disconnect';
  renameSync(host.escrow, path);
  try {
    command = await host.wire.send(packet, 'http');
    pending = await snapshot();
    const { reference } = pending.pending;
    assert.match(reference, /^[a-f0-9]{32}$/);
    assert.deepEqual(pending, { ...before, cancellation: action.decline ? null : before.cancellation,
      pending: { reference, op, seq: command.seq, ...(op === 'deposit' ? { payer: actor.address } : {}) } });
    assert.equal(existsSync(host.escrow), false);
    const changed = op === 'deposit' ? { ...action, currency: 'EUR' }
      : { ...action, sellerReturn: action.sellerReturn + 1 };
    await host.wire.send(await actor.packet(changed, { rid: packet.rid }), 'mcp', ['CONFLICT']);
    await resolver.refuse({ op: 'cancel', ...base }, 'CONFLICT');
    await resolver.refuse({ op: 'close', space }, 'CONFLICT');
    await ctx.delegate.refuse({ op: 'reconcile', space, target: reference });
    await resolver.act({ op: 'reconcile', space, target: reference });
    assert.deepEqual(await snapshot(), pending);
    assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
    await host.stop('SIGKILL');
  } finally {
    if (host.site) await host.stop();
    renameSync(path, host.escrow);
  }
  report.phase = op + '_restart';
  await host.start();
  assert.deepEqual(await snapshot(), pending);
  assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
  const target = pending.pending.reference;
  const reconcile = await resolver.packet({ op: 'reconcile', space, target });
  const start = performance.now();
  const recovered = await host.wire.send(reconcile, 'mcp');
  report.reconcileMs.push(elapsed(start));
  assert.ok(recovered.seq > command.seq);
  // Measure one small burst including local queueing, independently of recovery.
  const readers = [actor, resolver, host.reviewer, host.arbitrator];
  const packets = await Promise.all(readers.map(reader => reader.packet({ op: 'deal', space })));
  const begin = performance.now();
  const results = await Promise.all(packets.map(p => host.wire.send(p, 'http')));
  report.fourReadMs.push(elapsed(begin));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal(transferReceipt(ctx, results[0], action).reference, target);
  assert.deepEqual(await host.wire.send(reconcile, 'http'), recovered);
  report.reconciled++;
  return command;
}

async function transfer(ctx, actor, action, fault) {
  const { host, snapshot, space } = ctx;
  const packet = await actor.packet(action);
  let command;
  if (fault === 'offline') {
    const resolver = actor === host.buyer ? host.seller : host.buyer;
    command = await interrupted(ctx, actor, resolver, action, packet);
  } else if (fault === 'lost') {
    report.phase = action.op + '_lost_response';
    await loseReply(host.site.origin, packet);
    report.lostReplies++;
  } else {
    command = await host.wire.send(packet, 'mcp');
  }
  const saved = await actor.act({ op: 'receipt', space, target: packet.rid });
  assert.deepEqual(saved, { space, seq: saved.seq });
  if (command) assert.deepEqual(saved, command);
  const state = await snapshot();
  const result = transferReceipt(ctx, state, action);
  assert.deepEqual(await host.wire.send(packet, 'http'), saved);
  await actor.refuse(action, 'CONFLICT');
  assert.deepEqual(await snapshot(), state);
  ctx.receipts.push(result);
  ctx.authorizers.push(actor.address);
}

async function decision(ctx) {
  const { host, snapshot, deposit, rule, outcome, base, proposal } = ctx;
  const { buyer, seller, arbitrator } = host;
  if (outcome === mutual) return proposal;
  await transfer(ctx, buyer, deposit, outcome === formal ? 'offline' : 'normal');
  report.phase = 'missing_advance';
  await arbitrator.refuse(rule, 'CONFLICT');
  const partial = await snapshot();
  assert.equal(partial.dispute.deposits.length, 1);
  assert.equal(partial.dispute.ruling, null);
  assert.equal(partial.settlement, null);
  if (outcome === refund) return null;
  await transfer(ctx, seller, { ...deposit, payer: seller.address }, 'lost');
  report.phase = 'ruling';
  await buyer.refuse(rule);
  const result = await arbitrator.act(rule);
  await arbitrator.refuse(rule, 'CONFLICT');
  await buyer.refuse({ op: 'retract', ...base, case: ctx.case }, 'CONFLICT');
  const state = await snapshot();
  assert.deepEqual(state.dispute.ruling, { seq: result.seq, actor: arbitrator.address,
    reason: rule.reason, evidence: rule.evidence, sellerBps: rule.sellerBps });
  assert.equal(state.dispute.deposits.length, 2);
  assert.equal(state.settlement, null);
  assert.equal(state.phase, 'funded');
  return result.seq;
}

async function resolveCase(ctx, decisionSeq) {
  const { host, base, outcome, delegate, snapshot } = ctx;
  const { buyer, seller, arbitrator } = host;
  report.phase = 'execution_authority';
  if (outcome === refund) {
    const { seq } = await buyer.act({ op: 'cancel', ...base });
    const action = { ...base, op: 'refund', request: seq, amount: 10200, currency: 'USD', payee: buyer.address };
    await buyer.refuse(action);
    await seller.refuse({ ...action, amount: 10300 }, 'CONFLICT');
    await transfer(ctx, seller, action, 'normal');
    report.refunded++;
    return;
  }
  const execute = { op: 'execute', ...base, case: ctx.case, decision: decisionSeq, sellerBps: 6000,
    buyer: buyer.address, seller: seller.address, currency: 'USD',
    buyerReturn: outcome.buyerReturn, sellerReturn: outcome.sellerReturn };
  await arbitrator.refuse(execute);
  await delegate.refuse(execute);
  for (const change of [{ buyer: host.other.address }, { sellerReturn: execute.sellerReturn + 1 },
    { decision: ctx.case }, { sellerBps: 5999 }, { currency: 'EUR' }, { decline: ctx.case }]) {
    await seller.refuse({ ...execute, ...change }, 'CONFLICT');
  }
  if (outcome === formal) {
    await seller.refuse({ ...execute, decision: ctx.proposal }, 'CONFLICT');
    const { seq } = await buyer.act({ op: 'cancel', ...base });
    const unchanged = await snapshot();
    await seller.refuse(execute, 'CONFLICT');
    await seller.refuse({ ...execute, decline: seq - 1 }, 'CONFLICT');
    await buyer.refuse({ ...execute, decline: seq }, 'DENIED');
    assert.deepEqual(await snapshot(), unchanged);
    execute.decline = seq;
    ctx.decline = seq;
  }
  await transfer(ctx, seller, execute, outcome === formal ? 'offline' : 'lost');
  report.resolved++;
}

async function audit(ctx) {
  const { host, snapshot, space, receipts, authorizers } = ctx;
  const { buyer, seller, reviewer, arbitrator } = host;
  report.phase = 'closed_inspection';
  const final = await snapshot();
  assert.deepEqual([final.funding, ...final.dispute.deposits, final.settlement], receipts);
  assert.equal(final.cancellation, null);
  assert.deepEqual(final.paused, []);
  await seller.refuse({ op: 'cancel', ...ctx.base }, 'CONFLICT');
  const delegated = await ctx.delegate.packet({ op: 'deal', space });
  assert.deepEqual(await host.wire.send(delegated, 'http'), final);
  await buyer.act({ op: 'revoke', space, agent: ctx.delegate.address });
  await host.wire.send(delegated, 'mcp', ['DENIED']);
  await buyer.act({ op: 'close', space });
  const deal = { op: 'deal', space };
  assert.deepEqual(await arbitrator.act(deal), final);
  assert.deepEqual(await reviewer.act(deal), final);
  await readOriginals(arbitrator, ctx);
  await readOriginals(reviewer, ctx);
  const events = await pages(reviewer, 'history', space);
  assert.deepEqual(events, await pages(arbitrator, 'history', space));
  assert.deepEqual(events.map(event => event.seq), events.map((_, i) => i + 1));
  assert.equal(events.at(-1).op, 'close');
  const settled = events.filter(event => event.op === 'settled');
  assert.deepEqual(settled.map(event => event.actor), authorizers);
  assert.deepEqual(settled.map(event => event.data), receipts);
  const writes = events.filter(event => ['fund', 'deposit', 'execute', 'refund'].includes(event.op));
  assert.deepEqual(writes.map(event => event.actor), authorizers);
  assert.deepEqual(writes.map(event => event.op), receipts.map(item => item.op));
  assert.equal(writes.at(-1).data.decline, ctx.decline);
  for (const { seq, actor, reason, evidence } of [final.dispute, final.dispute.answer,
    final.dispute.proposal, ...final.dispute.responses, final.dispute.ruling].filter(Boolean)) {
    const event = events[seq - 1];
    assert.equal(event.actor, actor);
    assert.equal(event.as, actor);
    assert.equal(event.data.reason, reason);
    assert.deepEqual(event.data.evidence, evidence);
    assert.ok(Number.isSafeInteger(event.at) && event.at > 0);
  }
  for (const actor of [buyer, seller]) {
    const view = await pages(actor, 'history', space);
    assert.deepEqual(view, events.filter(event => event.op !== 'request' || event.seq === ctx.application));
  }
  const log = await pages(reviewer, 'audit', space);
  assert.ok(log.every(row => row.space === space && [reviewer.address, arbitrator.address].includes(row.actor)));
  for (const actor of [reviewer, arbitrator]) {
    const own = log.filter(row => row.actor === actor.address);
    for (const op of ['history', 'deal']) assert.ok(own.some(row => row.op === op));
    for (const { ref } of ctx.versions) {
      assert.ok(own.some(row => row.op === 'get' && row.file === ref.file && row.version === ref.version));
    }
  }
  assert.ok(log.some(row => row.actor === arbitrator.address && row.op === 'list'));
  report.auditRows += log.length;
  ctx.final = final;
}

// Read the stopped ledger independently of its lookup API, one row per reference.
function journal(host, cases) {
  assert.equal(host.site, null);
  const db = new DatabaseSync(join(host.escrow, 'ledger.sqlite'), { readOnly: true });
  try {
    const all = db.prepare('SELECT * FROM entries').all();
    assert.equal(all.length, cases.flatMap(ctx => ctx.receipts).length);
    assert.equal(db.prepare('SELECT holds FROM ledger').get().holds, 0);
    const final = new Map([
      [formal, [4120, -9800, 5940, -80, -80, 0, 0, -100, -100, 100]],
      [mutual, [4080, -9800, 5880, -80, -80, 0, 0, 0, 0, 0]],
      [refund, [10300, -9800, 0, -200, -200, 0, 0, -100, 0, 0]],
    ]);
    for (const ctx of cases) {
      const expected = {
        fund: [-10200, 9800, 0, 200, 200, 0, 0, 0, 0, 0],
        buyer_deposit: [-100, 0, 0, 0, 0, 0, 0, 100, 0, 0],
        seller_deposit: [0, 0, -100, 0, 0, 0, 0, 0, 100, 0],
        final: final.get(ctx.outcome),
      };
      for (const item of ctx.receipts) {
        const row = all.find(entry => entry.reference === item.reference);
        const stage = item.op === 'deposit' ? (item.payer === item.buyer ? 'buyer_deposit' : 'seller_deposit')
          : item.op === 'fund' ? 'fund' : 'final';
        assert.equal(row.space, ctx.space);
        assert.equal(row.stage, stage);
        assert.deepEqual(JSON.parse(row.receipt), item);
        const values = [row.buyer, row.held, row.seller, row.escrow_fee, row.platform_fee, row.payment_fee,
          row.payout_fee, row.buyer_deposit, row.seller_deposit, row.arbitration_fee];
        assert.deepEqual(values, expected[stage]);
        assert.equal(values.reduce((sum, amount) => sum + amount, 0), 0);
        report.journalRows++;
      }
    }
  } finally { db.close(); }
}

async function run(client, openEscrow) {
  Object.assign(report, { resolved: 0, refunded: 0, reconciled: 0, lostReplies: 0, auditRows: 0,
    journalRows: 0, reconcileMs: [], fourReadMs: [] });
  checkAmounts(client);
  const host = await operator(client, 'review');
  const cases = [];
  try {
    report.phase = 'new_operator';
    await host.start();
    for (const [role, outcome] of [['buyer', formal], ['seller', mutual], ['seller', refund]]) {
      report.phase = 'invitation_and_terms';
      const ctx = await openRoom(host, role);
      await fund(ctx);
      await translations(ctx);
      // On this path release would otherwise already be authorized by acceptance
      // once the buyer sends the release command.
      if (outcome === mutual) await host.buyer.act({ op: 'accept', ...ctx.base, delivery: ctx.delivery });
      Object.assign(ctx, { outcome, receipts: [ctx.held], authorizers: [host.buyer.address] });
      report.phase = 'challenge';
      await challenge(ctx, outcome === formal);
      report.phase = 'mediation';
      await hearing(ctx, outcome === mutual);
      const decisionSeq = await decision(ctx);
      await resolveCase(ctx, decisionSeq);
      await audit(ctx);
      cases.push(ctx);
    }
    report.phase = 'ledger_verification';
    await host.stop();
    const receipts = cases.flatMap(ctx => ctx.receipts);
    assert.equal(new Set(receipts.map(item => item.reference)).size, 9);
    inspect(host, openEscrow, receipts);
    journal(host, cases);
    report.phase = 'preserve_authority';
    const invalid = ['DENIED', 'CONFLICT', 'UNAVAILABLE', 'INVALID'];
    refuseOpen(host.dir, host.reviewer.address, invalid, host.escrow);
    refuseOpen(host.dir, host.reviewer.address, invalid, host.escrow, host.other.address);
    await host.start();
    for (const ctx of cases) {
      assert.deepEqual(await ctx.snapshot(), ctx.final);
      await ctx.delegate.refuse({ op: 'deal', space: ctx.space });
      await readOriginals(host.arbitrator, ctx);
    }
    await host.stop();
    measure(host);
  } finally { await host.stop(); }
}

if (import.meta.main && process.argv[2] === '--isolated') await exercise(run);
