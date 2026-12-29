// The launcher supplies an independently extracted release and an empty work
// directory. Every participant and inspector signs their own requests.
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { elapsed, exercise, inspect, measure, openRoom, operator, pages, price, quote,
  readOriginals, reopen, report, save, sum, translations, work } from './review.mjs';
import { loseReply, refuseOpen } from './wire.mjs';

const rules = 'trade-3.5';
const answerWindow = 72 * 3600 * 1000;
const award = { buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
  keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
  buyerCost: 0, sellerCost: 0, buyerReturn: 4080, sellerReturn: 5880 };

function pricing(client) {
  assert.equal(client.answerWindowMs, answerWindow);
  assert.ok(Object.isFrozen(client.tariff));
  assert.deepEqual(client.tariff, { standardBps: 200, flat: 500, platform: 200,
    cardBps: 100, fastBps: 50, legacyAdvance: 100 });
  assert.deepEqual(client.quote(price), quote);
  assert.deepEqual(client.quote({ ...price, plan: 'flat' }), { ...quote,
    escrowFee: 500, buyerEscrow: 250, buyerTotal: 10350, sellerNet: 9650 });
  assert.deepEqual(client.allocation35(price, 6000), award);
  for (const [amount, share, principal, buyer, seller] of [
    [10000, 0, 0, 10200, 0], [10000, 10000, 10000, 0, 9800], [10001, 5000, 5001, 5100, 4901],
  ]) {
    const outcome = client.allocation35({ ...price, amount }, share);
    assert.deepEqual([outcome.sellerPrincipal, outcome.buyerReturn, outcome.sellerReturn,
      outcome.buyerCost, outcome.sellerCost], [principal, buyer, seller, 0, 0]);
  }
}

async function recent(ctx, reader = ctx.host.buyer, before = 0) {
  const result = await reader.act({ op: 'recent', space: ctx.space, before });
  const { events, next, now, capacity } = result;
  assert.equal(result.space, ctx.space);
  assert.ok(Number.isSafeInteger(now) && now > 0);
  assert.ok(events.length <= 20 && (next === null || next === events[0].seq));
  let last = 0;
  for (const event of events) {
    assert.ok(event.seq > last && (!before || event.seq < before));
    last = event.seq;
  }
  for (const [key, limit] of [['eventsLeft', 4096], ['spaceBytesLeft', 64 * 2 ** 20],
    ['providerBytesLeft', 4 * 2 ** 30]]) {
    const n = capacity[key];
    assert.ok(Number.isSafeInteger(n) && n >= 0 && n <= limit);
  }
  assert.equal(typeof capacity.reserved, 'boolean');
  assert.equal(typeof capacity.canFund, 'boolean');
  return result;
}

async function activity(ctx, phase, step, who) {
  const { spaces } = await ctx.host.buyer.act({ op: 'list', after: '' });
  assert.equal(spaces.length, 1);
  const row = spaces[0];
  assert.equal(row.space, ctx.space);
  assert.equal(row.state, step === 'closed' ? 'closed' : 'open');
  assert.deepEqual(row.activity, { at: row.activity.at, phase, step, who });
  assert.equal(row.activity.at, (await recent(ctx)).events.at(-1).at);
}

// The actual template belongs to the revised terms. Later messages cannot
// change the required format or turn a private payment claim into funding.
async function approve(ctx) {
  const { host, space, snapshot } = ctx;
  const { client, provider, ledger, buyer, seller, agent, arbitrator } = host;
  const grant = { op: 'grant', space, agent: agent.address, until: Date.now() + 600_000 };
  await buyer.act(grant);
  ctx.delegate = agent.represent(buyer.address);
  const file = client.newId();
  const bytes = Buffer.from('Heading\r\n\r\nInstructions\r\n');
  const template = await buyer.act({ op: 'put', space, file, base: 0, name: 'format.txt',
    content: bytes.toString('base64') });
  ctx.template = { file, version: 1, digest: sum(bytes) };
  ctx.templateSeq = template.seq;
  const initial = { op: 'offer', space, base: 0, ...price, plan: 'flat', terms: 'Translate the notice.', files: [] };
  const earlier = await seller.act(initial);
  const stale = (await snapshot()).offer.agreement;
  await buyer.act({ op: 'approve', space, agreement: stale });
  const action = { ...initial, plan: 'standard', base: earlier.seq, files: [ctx.template],
    terms: 'Translate both paragraphs into Spanish. Use the two-paragraph format in the sample.' };
  const { seq } = await seller.act(action);
  const fields = { provider, ledger, buyer: buyer.address, seller: seller.address,
    arbitrator: arbitrator.address, seq, action };
  const agreement = sum(client.agreementBytes({ ...fields, rules }));
  const priorDomain = sum(client.agreementBytes(fields));
  assert.notEqual(priorDomain, agreement);
  const pending = await snapshot();
  assert.deepEqual(pending.approved, []);
  assert.deepEqual(pending.offer, { seq, action, actor: seller.address, agreement, quote });
  for (const digest of [stale, priorDomain]) await buyer.refuse({ op: 'approve', space, agreement: digest }, 'CONFLICT');
  const base = { space, agreement };
  await ctx.delegate.refuse({ op: 'approve', ...base });
  await seller.act({ op: 'approve', ...base });
  await buyer.act({ op: 'approve', ...base });
  const ready = await recent(ctx);
  assert.equal(ready.capacity.canFund, true);
  assert.equal(ready.capacity.reserved, false);
  await activity(ctx, 'negotiation', 'funding', 'buyer');
  Object.assign(ctx, { agreement, base, offer: seq, terms: action, previous: earlier.seq });
}

// The real command commits before the temporary simulator is put back. A
// different owner then recovers only that original reference after a restart.
async function outage(ctx, actor, recoverer, action) {
  const { host, space, snapshot } = ctx;
  const { op } = action;
  const packet = await actor.packet(action);
  const moved = host.escrow + '-offline';
  let state, command;
  report.phase = op + '_offline';
  renameSync(host.escrow, moved);
  try {
    command = await host.wire.send(packet, 'http');
    state = await snapshot();
    assert.match(state.pending.reference, /^[0-9a-f]{32}$/);
    assert.deepEqual(state.pending, { reference: state.pending.reference, op, seq: command.seq });
    assert.equal(state.settlement, null);
    assert.equal(state.cancellation, null);
    if (op === 'fund') assert.equal(state.funding, null);
    assert.equal((await recent(ctx)).capacity.reserved, op === 'fund');
    await activity(ctx, state.phase, 'pending', 'both');
    await actor.refuse(action, 'CONFLICT');
    await recoverer.refuse({ op: 'close', space }, 'CONFLICT');
    const check = { op: 'reconcile', space, target: state.pending.reference };
    await ctx.delegate.refuse(check);
    await recoverer.act(check);
    assert.deepEqual(await snapshot(), state);
    await host.stop('SIGKILL');
  } finally {
    if (host.site) await host.stop();
    renameSync(moved, host.escrow);
  }
  report.phase = op + '_reopen';
  await host.start();
  assert.deepEqual(await snapshot(), state);
  assert.equal((await recent(ctx)).capacity.reserved, op === 'fund');
  assert.deepEqual(await actor.act({ op: 'receipt', space, target: packet.rid }), command);
  assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
  assert.deepEqual(await snapshot(), state);
  const reconcile = await recoverer.packet({ op: 'reconcile', space, target: state.pending.reference });
  const start = performance.now();
  const response = await host.wire.send(reconcile, 'mcp');
  report.reconcileMs.push(elapsed(start));
  const done = await snapshot();
  assert.equal(done.pending, null);
  assert.equal((op === 'fund' ? done.funding : done.settlement).reference, state.pending.reference);
  assert.deepEqual(await host.wire.send(reconcile, 'http'), response);
  assert.deepEqual(await host.wire.send(packet, 'http'), command);
  assert.deepEqual(await snapshot(), done);
  return done;
}

async function fund(ctx, interrupt) {
  const { host, space, base, snapshot } = ctx;
  const { buyer, seller, provider, ledger } = host;
  const command = { ...base, op: 'fund', currency: 'USD', amount: 10200, payee: seller.address };
  await seller.act({ op: 'say', space, text: 'An outside payment was mentioned.' });
  await seller.refuse({ op: 'deliver', ...base, base: 0, note: 'Unfunded', files: [] }, 'CONFLICT');
  await buyer.refuse({ ...command, amount: 10350 }, 'CONFLICT');
  if (interrupt) await outage(ctx, buyer, seller, command);
  else await buyer.act(command);
  const { funding, phase, pending } = await snapshot();
  assert.equal(phase, 'funded');
  assert.equal(pending, null);
  assert.deepEqual(funding, { ...price, ...base, quote, provider, ledger, buyer: buyer.address,
    seller: seller.address, op: 'fund', delivery: null, reference: funding.reference, at: funding.at });
  ctx.held = funding;
  const { capacity } = await recent(ctx);
  assert.equal(capacity.reserved, true);
  assert.ok(capacity.spaceBytesLeft >= 2 ** 20 && capacity.providerBytesLeft >= 2 ** 20);
  report.headroomBytes.push(capacity.spaceBytesLeft);
  await activity(ctx, 'funded', 'delivery', 'seller');
}

function referenceAction(ctx) {
  const [first, second] = ctx.versions;
  return { op: 'refer', space: ctx.space, seqs: [ctx.delivery, second.seq, ctx.offer],
    files: [second.ref, first.ref, ctx.template] };
}

async function verifyLatest(ctx, reader) {
  const { space, delivery, offer, versions: [first, second] } = ctx;
  const deal = await reader.act({ op: 'deal', space });
  assert.equal(deal.delivery.seq, delivery);
  assert.deepEqual(deal.delivery.files, [second.ref]);
  const reply = await reader.act(referenceAction(ctx));
  assert.deepEqual(reply.events.map(row => row.seq), [ctx.templateSeq, offer, first.seq, second.seq, delivery]);
  const [sample, terms, v1, v2, submitted] = reply.events;
  assert.equal(sample.data.digest, ctx.template.digest);
  assert.equal(terms.data.agreement, ctx.agreement);
  assert.equal(terms.data.terms, ctx.terms.terms);
  assert.deepEqual(terms.data.files, [ctx.template]);
  assert.equal(v1.data.digest, first.ref.digest);
  assert.equal(v2.data.digest, second.ref.digest);
  assert.equal(submitted.actor, ctx.host.seller.address);
  assert.deepEqual(submitted.data.files, [second.ref]);
  const copy = await reader.act({ op: 'get', space, file: second.ref.file, version: 2 });
  assert.equal(copy.content, second.bytes.toString('base64'));
  assert.equal(copy.digest, second.ref.digest);
  report.verifiedBytes += second.bytes.length;
  report.references++;
}

async function longRecord(ctx) {
  report.phase = 'revision_lookup';
  const { host, space, base, delegate } = ctx;
  await translations(ctx);
  let seq = ctx.delivery;
  const readers = [host.buyer, host.seller, delegate];
  for (const target of [39, 40, 41, 109]) {
    while (seq < target) {
      const text = seq === 108 ? 'Please add a third language.' : 'Formatting note ' + seq;
      const entry = await host.buyer.act({ op: 'say', space, text });
      seq++;
      assert.equal(entry.seq, seq);
    }
    if (target === 109) {
      await host.stop();
      await host.start();
    }
    for (const actor of readers) {
      const current = await recent(ctx, actor);
      assert.equal(current.events.length, 20);
      assert.equal(current.next, target - 19);
      assert.equal(current.events.at(-1).seq, target);
      assert.equal(current.capacity.reserved, false);
      report.maxRecentBytes = Math.max(report.maxRecentBytes, Buffer.byteLength(JSON.stringify(current)));
      await verifyLatest(ctx, actor);
    }
    report.checkpoints.push(target);
  }
  // No traversal from event one has occurred since the provider reopened.
  await host.buyer.act({ op: 'pause', ...base });
  await activity(ctx, 'funded', 'paused', 'buyer');
  await delegate.refuse({ op: 'pause', ...base });
  const page = await recent(ctx, delegate, 90);
  assert.deepEqual(page.events.map(item => item.seq), Array.from({ length: 20 }, (_, i) => 70 + i));
  const refs = referenceAction(ctx);
  await host.buyer.refuse({ ...refs, files: [{ ...ctx.versions[1].ref, digest: ctx.template.digest }] }, 'CONFLICT');
  await host.seller.refuse({ ...refs, seqs: [ctx.offer, 999999] }, 'NOT_FOUND');
  await host.arbitrator.refuse(refs);
  await host.other.refuse({ op: 'recent', space, before: 0 });
}

async function lost(ctx, actor, action) {
  const { space, host } = ctx;
  const packet = await actor.packet(action);
  await loseReply(host.site.origin, packet);
  const result = await actor.act({ op: 'receipt', space, target: packet.rid });
  assert.deepEqual(result, { space, seq: result.seq });
  assert.ok(Number.isSafeInteger(result.seq) && result.seq > 0);
  assert.deepEqual(await host.wire.send(packet, 'mcp'), result);
  report.lostReplies++;
  return result.seq;
}

async function ruling(ctx) {
  report.phase = 'answer_window';
  const { space, base, snapshot, host, offer, delivery, delegate } = ctx;
  const { buyer, seller, reviewer, arbitrator } = host;
  const challenge = { op: 'challenge', ...base, base: 0, delivery, evidence: [offer, delivery],
    reason: 'The second paragraph from the agreed template is missing in revision two.' };
  await buyer.refuse({ ...challenge, delivery: ctx.versions[0].delivery }, 'CONFLICT');
  await delegate.refuse(challenge);
  const first = await buyer.act(challenge);
  await buyer.act({ op: 'retract', ...base, case: first.seq });
  assert.deepEqual((await snapshot()).paused, [buyer.address]);
  await buyer.refuse(challenge, 'CONFLICT');
  const { seq } = await buyer.act({ ...challenge, base: first.seq });
  const open = await snapshot();
  const { events, now } = await recent(ctx, arbitrator);
  const event = events.at(-1);
  assert.equal(event.seq, seq);
  const answerDue = event.at + answerWindow;
  assert.equal(event.data.answerDue, answerDue);
  assert.ok(answerDue > now);
  assert.deepEqual(open.dispute, { seq, actor: buyer.address, delivery, reason: challenge.reason,
    evidence: challenge.evidence, retracted: false, answerDue, answer: null, ruling: null });
  await activity(ctx, 'funded', 'answer', 'seller');
  await verifyLatest(ctx, arbitrator);
  await readOriginals(arbitrator, ctx);
  await buyer.refuse({ op: 'resume', ...base }, 'CONFLICT');
  await buyer.refuse({ op: 'close', space }, 'CONFLICT');
  const current = { ...base, case: seq };
  const reason = 'The approved sample requires both paragraphs. The later request for a third language was not agreed.';
  const evidence = [offer, delivery, ctx.templateSeq, ...ctx.versions.map(v => v.seq)];
  const decide = { ...current, op: 'decide', answer: 0, sellerBps: 6000, reason, evidence };
  const stale = await arbitrator.packet(decide);
  await arbitrator.refuse(decide, 'CONFLICT');
  assert.deepEqual(await snapshot(), open);
  const answer = { op: 'answer', ...current, evidence: [ctx.versions[0].seq],
    reason: 'The original Spanish draft included both paragraphs.' };
  await buyer.refuse(answer);
  const reply = await seller.act(answer);
  await seller.refuse(answer, 'CONFLICT');
  await host.wire.send(stale, 'mcp', ['CONFLICT']);
  await activity(ctx, 'funded', 'decision', 'arbitrator');
  decide.answer = reply.seq;
  for (const actor of [buyer, seller, reviewer, delegate]) await actor.refuse(decide);
  for (const refs of [[offer], [delivery], [ctx.previous, delivery], [offer, ctx.versions[0].delivery],
    [offer, delivery, ctx.application], [offer, delivery, 999999]]) {
    await arbitrator.refuse({ ...decide, evidence: refs }, 'CONFLICT');
  }
  const legacy = { ...current, reason, evidence, sellerBps: 6000 };
  await arbitrator.refuse({ ...legacy, op: 'mediate' }, 'INVALID');
  await arbitrator.refuse({ ...legacy, op: 'rule', proposal: reply.seq }, 'INVALID');
  await buyer.refuse({ ...current, op: 'respond', agree: true, reason, proposal: reply.seq }, 'INVALID');
  await seller.refuse({ ...current, op: 'deposit', proposal: reply.seq, payer: seller.address,
    amount: 100, currency: 'USD' }, 'INVALID');

  report.phase = 'one_ruling';
  const decision = await lost(ctx, arbitrator, decide);
  await arbitrator.refuse({ ...decide, sellerBps: 0 }, 'CONFLICT');
  await buyer.refuse({ ...current, op: 'retract' }, 'CONFLICT');
  await buyer.refuse({ ...challenge, base: seq }, 'CONFLICT');
  const ruled = await snapshot();
  assert.deepEqual(ruled.dispute, { ...open.dispute,
    answer: { seq: reply.seq, actor: seller.address, reason: answer.reason, evidence: answer.evidence },
    ruling: { seq: decision, actor: arbitrator.address, answer: reply.seq, sellerBps: 6000, reason, evidence } });
  assert.equal(ruled.settlement, null);
  assert.equal(ruled.pending, null);
  await activity(ctx, 'funded', 'execution', 'both');
  ctx.decision = decision;
  ctx.case = seq;
}

async function execute(ctx) {
  report.phase = 'explicit_execution';
  const { host, base, space, decision, snapshot } = ctx;
  const { buyer, seller, reviewer, arbitrator } = host;
  const action = { ...base, op: 'execute', decision, case: ctx.case, currency: 'USD', sellerBps: 6000,
    buyer: buyer.address, seller: seller.address, buyerReturn: 4080, sellerReturn: 5880 };
  for (const actor of [ctx.delegate, reviewer, arbitrator]) await actor.refuse(action);
  for (const change of [{ sellerReturn: 5940 }, { buyerReturn: 4120 }, { currency: 'EUR' },
    { seller: host.other.address }, { decision: ctx.case }, { decline: ctx.case }]) {
    await seller.refuse({ ...action, ...change }, 'CONFLICT');
  }
  const old = await seller.act({ op: 'cancel', ...base });
  await seller.refuse(action, 'CONFLICT');
  await seller.act({ op: 'withdraw', ...base, request: old.seq });
  const request = await buyer.act({ op: 'cancel', ...base });
  await activity(ctx, 'funded', 'execution', 'both');
  await buyer.refuse({ ...action, decline: request.seq }, 'DENIED');
  await seller.refuse({ ...action, decline: old.seq }, 'CONFLICT');
  await seller.refuse(action, 'CONFLICT');
  const done = await outage(ctx, seller, buyer, { ...action, decline: request.seq });
  assert.equal(done.phase, 'resolved');
  assert.deepEqual(done.paused, []);
  assert.equal(done.cancellation, null);
  assert.equal(done.dispute.ruling.seq, decision);
  const { at, reference } = done.settlement;
  assert.deepEqual(done.settlement, { ...ctx.held, op: 'execute', delivery: ctx.delivery, case: ctx.case,
    decision, sellerBps: 6000, allocation: award, at, reference });
  await buyer.refuse(action, 'CONFLICT');
  await seller.refuse({ op: 'refund', ...base, request: request.seq, amount: 10200,
    currency: 'USD', payee: buyer.address }, 'CONFLICT');
  await ctx.delegate.act({ op: 'recent', space, before: 0 });
  await buyer.act({ op: 'revoke', space, agent: ctx.delegate.address });
  await ctx.delegate.refuse(referenceAction(ctx));
  await ctx.delegate.refuse({ op: 'recent', space, before: 0 });
  assert.deepEqual(await snapshot(), done);
  ctx.final = done;
  ctx.decline = request.seq;
}

async function refund(ctx) {
  report.phase = 'unanswered_case_refund';
  const { host, space, base, snapshot } = ctx;
  const { buyer, seller, arbitrator } = host;
  const row = await recent(ctx);
  assert.ok(!row.events.some(item => item.actor === host.other.address));
  await buyer.refuse({ op: 'refer', space, seqs: [ctx.application - 1, ctx.offer], files: [] }, 'NOT_FOUND');
  const reason = 'We cannot start the translation this week.';
  const { seq } = await seller.act({ op: 'challenge', ...base, base: 0, delivery: 0, reason, evidence: [] });
  await activity(ctx, 'funded', 'answer', 'buyer');
  await arbitrator.refuse({ op: 'decide', ...base, case: seq, answer: 0,
    sellerBps: 0, reason, evidence: [ctx.offer] }, 'CONFLICT');
  const request = await seller.act({ op: 'cancel', ...base });
  const command = { op: 'refund', ...base, request: request.seq, amount: 10200, currency: 'USD', payee: buyer.address };
  await seller.refuse(command);
  await lost(ctx, buyer, command);
  const done = await snapshot();
  assert.equal(done.phase, 'refunded');
  assert.equal(done.pending, null);
  assert.equal(done.dispute.ruling, null);
  assert.equal(done.dispute.answer, null);
  const { at, reference } = done.settlement;
  assert.deepEqual(done.settlement, { ...ctx.held, op: 'refund', at, reference });
  assert.equal((await recent(ctx)).capacity.reserved, false);
  await buyer.refuse(command, 'CONFLICT');
  ctx.final = done;
}

async function close(ctx) {
  report.phase = 'inspect_closed';
  const { host, space, final } = ctx;
  const { buyer, reviewer, arbitrator } = host;
  await activity(ctx, final.phase, 'finished', null);
  await buyer.act({ op: 'close', space });
  await activity(ctx, final.phase, 'closed', null);
  await ctx.delegate.refuse({ op: 'recent', space, before: 0 });
  const events = await pages(reviewer, 'history', space);
  assert.deepEqual(events.map(event => event.seq), events.map((_, i) => i + 1));
  assert.equal(events.at(-1).op, 'close');
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data), [ctx.held, final.settlement]);
  const decisions = events.filter(e => e.op === 'decide').length;
  const advances = events.filter(e => e.op === 'deposit').length;
  assert.equal(decisions, ctx.decision ? 1 : 0);
  assert.equal(advances, 0);
  assert.ok(!events.some(e => ['rule', 'respond', 'mediate'].includes(e.op)));
  report.decisions += decisions;
  report.advances += advances;
  report[final.phase]++;
  if (ctx.decision) {
    assert.equal(events.find(e => e.op === 'execute').data.decline, ctx.decline);
    assert.equal(events.filter(e => e.op === 'settled').at(-1).actor, host.seller.address);
    await verifyLatest(ctx, reviewer);
    await recent(ctx, reviewer);
    const audit = await pages(reviewer, 'audit', space);
    for (const actor of [reviewer, arbitrator]) {
      for (const op of ['recent', 'refer', 'get']) assert.ok(audit.some(e => e.actor === actor.address && e.op === op));
    }
    await arbitrator.refuse({ op: 'audit', space, after: 0 });
    report.auditRows = audit.length;
  }
  const original = await pages(buyer, 'history', space);
  const recovered = [];
  let before = 0;
  for (let i = 0; i < 10; i++) {
    const { next, events } = await recent(ctx, buyer, before);
    recovered.unshift(...events);
    if (!next) break;
    assert.ok(!before || next < before);
    before = next;
  }
  assert.deepEqual(recovered, original);
  assert.deepEqual(await ctx.snapshot(), final);
  ctx.receipts = [ctx.held, final.settlement];
}

function checkLedger(ctx, openEscrow) {
  const { host, receipts } = ctx;
  inspect(host, openEscrow, receipts);
  const db = new DatabaseSync(join(host.escrow, 'ledger.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT holds FROM ledger').get().holds, 0);
    const rows = db.prepare("SELECT * FROM entries ORDER BY stage='final'").all();
    assert.deepEqual(rows.map(row => row.stage), ['fund', 'final']);
    const debit = [-10200, 9800, 0, 200, 200, 0, 0];
    const final = ctx.decision ? [4080, -9800, 5880, -80, -80, 0, 0] : [10200, -9800, 0, -200, -200, 0, 0];
    for (const [i, row] of rows.entries()) {
      assert.deepEqual(JSON.parse(row.receipt), receipts[i]);
      assert.equal(row.reference, receipts[i].reference);
      const values = [row.buyer, row.held, row.seller, row.escrow_fee, row.platform_fee, row.payment_fee, row.payout_fee];
      assert.deepEqual(values, i ? final : debit);
      assert.equal(values.reduce((a, b) => a + b), 0);
      report.journalRows++;
    }
  } finally { db.close(); }
}

async function run(client, openEscrow) {
  Object.assign(report, { resolved: 0, refunded: 0, decisions: 0, advances: 0,
    checkpoints: [], maxRecentBytes: 0, references: 0, headroomBytes: [],
    offlineCopies: 0, offlineReceipts: 0, copyBytes: 0, reconcileMs: [], lostReplies: 0, journalRows: 0 });
  report.phase = 'quote';
  pricing(client);
  const identities = { buyer: await client.generateIdentity(), seller: await client.generateIdentity() };
  const a = await operator(client, 'one', identities, rules);
  const b = await operator(client, 'two', identities, rules);
  const dir = join(work, 'copies');
  mkdirSync(dir, { mode: 0o700 });
  const key = join(dir, 'owner.key');
  writeFileSync(key, JSON.stringify(identities.buyer), { mode: 0o600, flag: 'wx' });
  try {
    report.phase = 'new_providers';
    await a.start();
    await b.start();
    assert.equal(new Set([a.provider, a.ledger, b.provider, b.ledger]).size, 4);
    report.phase = 'revised_offer';
    const first = await openRoom(a, 'buyer', { competing: false });
    await approve(first);
    await fund(first, true);
    await longRecord(first);
    await ruling(first);
    await execute(first);
    await close(first);
    await b.wire.send(await a.buyer.packet({ op: 'deal', space: first.space }), 'mcp', ['INVALID']);
    await b.buyer.refuse({ op: 'deal', space: first.space }, 'NOT_FOUND');
    report.phase = 'separate_order';
    const second = await openRoom(b, 'seller');
    await approve(second);
    await fund(second, false);
    await refund(second);
    await close(second);

    report.phase = 'export';
    const copies = [save(dir, key, first, 'award', first.receipts, 'mcp'),
      save(dir, key, second, 'refund', second.receipts, 'http')];
    await a.stop();
    await b.stop();
    unlinkSync(key);
    report.phase = 'offline';
    for (const copy of copies) reopen(dir, copy);
    report.phase = 'stopped_pairs';
    for (const ctx of [first, second]) {
      checkLedger(ctx, openEscrow);
      measure(ctx.host);
    }
    const invalid = ['DENIED', 'INVALID', 'CONFLICT', 'UNAVAILABLE'];
    refuseOpen(a.dir, a.reviewer.address, invalid, a.escrow, a.arbitrator.address);
    refuseOpen(a.dir, a.reviewer.address, invalid, b.escrow, a.arbitrator.address, rules);
    for (const ctx of [first, second]) {
      await ctx.host.start();
      assert.deepEqual(await ctx.snapshot(), ctx.final);
      await ctx.host.stop();
    }
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
}

if (import.meta.main && process.argv[2] === '--isolated') await exercise(run);
