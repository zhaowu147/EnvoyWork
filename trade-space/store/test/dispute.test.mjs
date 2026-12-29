import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementBytes, digest } from '../../protocol/client.mjs';
import { openStore } from '../index.mjs';
import { audit, get, grant, history, invitation, list, receipt, say } from './support.mjs';
import { deal, offer, ref, simulated, upload } from './simulation.mjs';
import { deposit, execute, fixture, funded, propose, respond, ruling } from './case-support.mjs';

const denied = { code: 'DENIED' };
const invalid = { code: 'INVALID' };
const conflict = { code: 'CONFLICT' };
const unavailable = { code: 'UNAVAILABLE' };
const rules = 'trade-3.3';

test('the dedicated arbitrator is pinned to both the store and the agreement, with no access before referral', async t => {
  const site = await fixture(t);
  const { call, config, provider, ledger, buyer, seller, reviewer, arbitrator, other } = site;
  site.close();
  const existing = { ...config, mode: 'existing' };
  assert.throws(() => openStore({ ...existing, escrowDir: undefined }), invalid);
  assert.throws(() => openStore({ ...existing, arbitrator: reviewer.address }), invalid);
  assert.throws(() => openStore({ ...existing, arbitrator: 'invalid' }), invalid);
  assert.throws(() => openStore({ ...existing, arbitrator: other.address }), denied);
  assert.throws(() => openStore({ ...existing, arbitrator: undefined }), unavailable);
  site.reopen();
  const legacy = await simulated(t);
  legacy.close();
  assert.throws(() => openStore({ ...legacy.config, mode: 'existing', arbitrator: arbitrator.address }), unavailable);
  legacy.reopen();
  const old = await legacy.approved();
  await assert.rejects(legacy.call(legacy.buyer, { ...old.basis, op: 'challenge', base: 0,
    delivery: 0, reason: 'Wrong mode.', evidence: [] }), invalid);
  await assert.rejects(call(buyer, { ...invitation, rules: 'trade-3.2' }), invalid);
  await assert.rejects(call(arbitrator, { ...invitation, rules }), denied);
  const { space } = await call(seller, { ...invitation, role: 'seller', rules });
  const apply = { op: 'request', space, creator: seller.address, rules };
  await assert.rejects(call(arbitrator, apply), denied);
  await assert.rejects(call(arbitrator, { op: 'preview', space }), denied);
  await call(other, apply);
  await call(buyer, apply);
  assert.equal((await call(seller, history(space))).events.length, 3);
  await call(seller, { op: 'admit', space, candidate: buyer.address });
  for (const owner of [seller, buyer]) {
    assert.equal(JSON.stringify(await call(owner, history(space))).includes(other.address), false);
    await assert.rejects(call(owner, grant(space, arbitrator)), denied);
  }
  assert.equal((await call(reviewer, history(space))).events.length, 4);
  const action = offer(space);
  const { seq } = await call(buyer, action);
  const inputs = { provider, ledger, buyer: buyer.address, seller: seller.address, seq, action };
  const first = await digest(agreementBytes(inputs));
  const agreement = await digest(agreementBytes({ ...inputs, arbitrator: arbitrator.address }));
  assert.notEqual(first, agreement);
  assert.equal((await call(buyer, deal(space))).offer.agreement, agreement);
  await assert.rejects(call(seller, { op: 'approve', space, agreement: first }), conflict);
  await call(seller, say(space, 'A private payment is claimed.'));
  await assert.rejects(call(buyer, { op: 'challenge', space, agreement, base: 0, delivery: 0,
    evidence: [], reason: 'No hold.' }), conflict);
  await assert.rejects(call(arbitrator, deal(space)), denied);
  assert.deepEqual(await call(arbitrator, list()), { spaces: [], next: null });
  await call(buyer, { op: 'close', space });
  await assert.rejects(call(arbitrator, history(space)), denied);
});

test('a contested second translation requires both responses, two advances, a ruling and exact owner execution', async t => {
  const site = await fixture(t);
  const { call, prepare, run, buyer, seller, reviewer, arbitrator, agent, other, reopen } = site;
  const { space, basis, read } = await funded(site, 'seller');
  const note = 'The first draft contained the whole passage.';
  const first = await call(seller, upload(space, 'The garden closes at dusk.\nUse the south gate.'));
  const delivery = { ...basis, op: 'deliver', note, base: 0, files: [ref(first)] };
  const draft = await call(seller, delivery);
  const second = await call(seller, upload(space, 'The garden closes at dusk.', first.file, 1));
  const corrected = await call(seller, { ...delivery, files: [ref(second)], base: draft.seq, note: 'Revised' });
  const challenge = { ...basis, op: 'challenge', delivery: corrected.seq, base: 0,
    reason: 'The last paragraph is missing.\n', evidence: [second.seq, first.seq] };
  await call(buyer, grant(space, agent));
  const as = { as: buyer.address };
  await assert.rejects(call(agent, challenge, as), denied);
  for (const action of [deal(space), history(space), get(space, first.file, 1), audit(space)]) {
    await assert.rejects(call(arbitrator, action), denied);
  }
  await assert.rejects(call(buyer, { ...challenge, delivery: draft.seq }), conflict);
  await assert.rejects(call(buyer, { ...challenge, evidence: [2] }), conflict);
  await assert.rejects(call(buyer, { ...challenge, evidence: [9999] }), conflict);
  await call(buyer, { ...basis, op: 'pause' });
  const opened = await call(buyer, challenge);
  const item = { ...basis, case: opened.seq };
  const answer = { ...item, op: 'answer', reason: note, evidence: [draft.seq] };
  const mediate = { ...item, op: 'mediate', sellerBps: 5000, reason: 'Consider an even split.', evidence: [first.seq] };
  await assert.rejects(call(arbitrator, mediate), conflict);
  await assert.rejects(call(buyer, answer), denied);
  await assert.rejects(call(buyer, { ...basis, op: 'resume' }), conflict);
  await assert.rejects(call(seller, { ...delivery, base: corrected.seq }), conflict);
  await assert.rejects(call(buyer, { ...basis, op: 'accept', delivery: corrected.seq }), conflict);
  await assert.rejects(call(buyer, challenge), conflict);
  await call(seller, say(space, 'Please compare the original.'));
  const answered = await call(seller, answer);
  await assert.rejects(call(seller, answer), conflict);
  for (const who of [buyer, seller, reviewer, other]) await assert.rejects(call(who, mediate), denied);
  await assert.rejects(call(agent, mediate, as), denied);
  await assert.rejects(call(arbitrator, { ...mediate, evidence: [2] }), conflict);
  for (const action of [say(space, 'No role'), audit(space), { op: 'close', space }, grant(space, agent)]) {
    await assert.rejects(call(arbitrator, action), denied);
  }
  const packet = await prepare(arbitrator, mediate);
  const proposed = run(packet);
  const target = { ...item, proposal: proposed.seq };
  reopen();
  assert.deepEqual(run(packet), proposed);
  assert.deepEqual(await call(arbitrator, receipt(space, packet.rid)), proposed);
  await assert.rejects(call(arbitrator, { op: 'receipt', target: packet.rid }), denied);
  await assert.rejects(call(buyer, { ...item, op: 'retract' }), conflict);
  const pending = await read(arbitrator);
  assert.deepEqual(pending.dispute, {
    seq: opened.seq, actor: buyer.address, delivery: corrected.seq, reason: challenge.reason,
    evidence: challenge.evidence, retracted: false, responses: [], deposits: [], ruling: null,
    answer: { seq: answered.seq, actor: seller.address, reason: note, evidence: answer.evidence },
    proposal: { seq: proposed.seq, actor: arbitrator.address, sellerBps: 5000, reason: mediate.reason, evidence: mediate.evidence },
  });
  assert.deepEqual(await call(agent, deal(space), as), pending);
  for (const file of [first, second]) assert.equal((await call(arbitrator, get(space, first.file, file.version))).digest, file.digest);
  await assert.rejects(call(arbitrator, respond(target, true)), denied);
  await assert.rejects(call(buyer, respond({ ...target, proposal: opened.seq }, true)), conflict);
  await call(seller, respond(target, false));
  await assert.rejects(call(seller, respond(target, true)), conflict);
  await assert.rejects(call(seller, deposit(target, seller)), conflict);
  await assert.rejects(call(arbitrator, ruling(target)), conflict);
  await call(buyer, respond(target, true));
  await assert.rejects(call(buyer, deposit(target, seller)), denied);
  await assert.rejects(call(buyer, deposit(target, buyer, 'EUR')), conflict);
  await assert.rejects(call(agent, deposit(target, buyer), as), denied);
  await call(seller, deposit(target, seller));
  await assert.rejects(call(seller, deposit(target, seller)), conflict);
  await assert.rejects(call(arbitrator, ruling(target)), conflict);
  await call(buyer, deposit(target, buyer));
  const paid = await read();
  assert.deepEqual(paid.dispute.deposits.map(r => r.payer), [seller.address, buyer.address]);
  assert.deepEqual(paid.dispute.responses.map(r => r.agree), [false, true]);
  await assert.rejects(call(seller, execute(paid)), conflict);
  const final = await call(arbitrator, ruling(target));
  await assert.rejects(call(arbitrator, ruling(target)), conflict);
  const authorized = await read();
  assert.equal(authorized.phase, 'funded');
  assert.equal(authorized.settlement, null);
  const instruction = execute(authorized);
  assert.equal(instruction.decision, final.seq);
  assert.deepEqual([instruction.buyerReturn, instruction.sellerReturn], [4120, 5940]);
  for (const wrong of [{ decision: proposed.seq }, { buyer: other.address }, { seller: buyer.address },
    { currency: 'CNY' }, { buyerReturn: 0 }, { sellerReturn: 0 }, { sellerBps: 5000 }]) {
    await assert.rejects(call(buyer, { ...instruction, ...wrong }), conflict);
  }
  for (const who of [reviewer, arbitrator, other]) await assert.rejects(call(who, instruction), denied);
  await assert.rejects(call(agent, instruction, as), denied);
  const cancelled = await call(buyer, { ...basis, op: 'cancel' });
  await assert.rejects(call(seller, instruction), conflict);
  const execution = await prepare(seller, { ...instruction, decline: cancelled.seq });
  const done = run(execution);
  reopen();
  assert.deepEqual(run(execution), done);
  await assert.rejects(call(buyer, instruction), conflict);
  const result = await read(reviewer);
  assert.equal(result.phase, 'resolved');
  assert.equal(result.cancellation, null);
  assert.equal(result.settlement.decision, final.seq);
  assert.equal(result.settlement.allocation.buyerReturn, 4120);
  assert.equal(result.settlement.allocation.sellerReturn, 5940);
  assert.deepEqual(result.paused, []);
  await call(buyer, { op: 'close', space });
  assert.deepEqual(await read(arbitrator), result);
  assert.deepEqual((await call(arbitrator, list())).spaces.map(x => x.space), [space]);
  const events = (await call(arbitrator, history(space))).events;
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data),
    [result.funding, ...result.dispute.deposits, result.settlement]);
  assert.ok(events.every(e => !Object.hasOwn(e.data, 'content')));
  const log = (await call(reviewer, audit(space))).entries.filter(r => r.actor === arbitrator.address);
  assert.deepEqual(log.filter(r => r.op === 'get').map(r => r.version), [1, 2]);
  assert.ok(log.some(r => r.op === 'list') && log.some(r => r.op === 'history'));
  assert.ok(log.some(r => r.op === 'receipt') && log.some(r => r.op === 'deal'));
});

test('indexed referral pages exclude unrelated spaces and preserve inspection access after retraction', async t => {
  const site = await fixture(t);
  const { buyer, call, room, reviewer, arbitrator, reopen } = site;
  const unrelated = await room();
  const ids = [];
  for (let n = 0; n < 41; n++) {
    const { challenge, basis, space } = await funded(site);
    const { seq } = await call(buyer, challenge);
    if (n === 0) await call(buyer, { ...basis, op: 'retract', case: seq });
    ids.push(space);
  }
  reopen();
  const page = await call(arbitrator, list());
  assert.equal(page.spaces.length, 40);
  assert.equal(page.next, page.spaces.at(-1).space);
  const last = await call(arbitrator, list(page.next));
  assert.equal(last.next, null);
  assert.deepEqual([...page.spaces, ...last.spaces].map(row => row.space), ids.toSorted());
  await assert.rejects(call(arbitrator, deal(unrelated)), denied);
  assert.equal((await call(reviewer, audit(unrelated))).entries.length, 0);
  assert.equal((await call(reviewer, audit(ids.at(-1)))).entries[0].op, 'list');
});

test('a retracted challenge preserves the hold and cancellation, a fresh one can settle by agreement', async t => {
  const site = await fixture(t);
  const { call, buyer, seller, arbitrator } = site;
  const order = await funded(site);
  const { space, basis, read, challenge } = order;
  await call(seller, { ...basis, op: 'pause' });
  const { seq: request } = await call(buyer, { ...basis, op: 'cancel' });
  const first = await call(buyer, challenge);
  const item = { ...basis, case: first.seq };
  await assert.rejects(call(seller, { ...item, op: 'retract' }), denied);
  await call(seller, { ...item, op: 'answer', reason: 'Please reconsider.', evidence: [] });
  await call(buyer, { ...item, op: 'retract' });
  const previous = await read();
  assert.ok(previous.dispute.retracted);
  assert.deepEqual(previous.paused, [seller.address]);
  assert.equal(previous.cancellation.seq, request);
  await assert.rejects(call(seller, challenge), conflict);
  order.challenge = { ...challenge, base: first.seq };
  const target = await propose(site, order);
  for (const who of [buyer, seller]) await call(who, respond(target, true));
  await assert.rejects(call(seller, deposit(target, seller)), conflict);
  await assert.rejects(call(arbitrator, ruling(target)), conflict);
  const action = execute(await read());
  assert.deepEqual([action.buyerReturn, action.sellerReturn], [4080, 5880]);
  await assert.rejects(call(buyer, action), conflict);
  await call(buyer, { ...basis, op: 'withdraw', request });
  await call(buyer, action);
  const result = await read();
  assert.equal(result.phase, 'resolved');
  assert.equal(result.settlement.decision, target.proposal);
  assert.equal(result.settlement.delivery, 0);
  assert.equal(result.settlement.allocation.buyerCost + result.settlement.allocation.sellerCost, 0);
  assert.equal((await call(arbitrator, history(space))).events.filter(e => e.op === 'challenge').length, 2);
});
