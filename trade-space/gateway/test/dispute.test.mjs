import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import test from 'node:test';
import { agreementBytes, allocation, digest, generateIdentity, newId } from '../../protocol/client.mjs';
import { list, rpc, send, site, submit, version } from './local.mjs';

const mode = { disputes: true };
const hash = text => createHash('sha256').update(text).digest('hex');

async function refused(s, identity, action, code = 'DENIED', options) {
  const packet = await s.packet(identity, action, options);
  const status = { INVALID: 400, DENIED: 403, CONFLICT: 409 }[code];
  for (const mcp of [false, true]) {
    assert.deepEqual(await submit(s.origin, packet, mcp, status), { ok: false, error: code });
  }
}

test('only an opted-in provider advertises the arbitrator, guide and fees on HTTP and MCP', async t => {
  for (const options of [{}, { simulation: true }, mode]) {
    const s = await site(t, options);
    const info = (await send(s.origin, '/v1/provider')).json();
    const guide = (await send(s.origin, '/SKILL.md')).text;
    const init = await rpc(s.origin, 'initialize', {
      protocolVersion: version, clientInfo: { name: 'local', version: '1' }, capabilities: {},
    });
    const { instructions, serverInfo } = init.json().result;
    const tools = (await rpc(s.origin, 'tools/list', {})).json().result.tools;
    assert.deepEqual(tools.map(tool => tool.name), ['describe', 'trade']);
    const reply = await rpc(s.origin, 'tools/call', { name: 'describe' });
    assert.deepEqual(JSON.parse(reply.json().result.content[0].text), { provider: info, guide });
    if (!options.disputes) {
      assert.equal(hash(guide), options.simulation
        ? 'ad336473243154b31a946bc4748abddc4c8ea709c5e4dbad0f2628bf9ba400d4'
        : 'ef6bfa9a2d2d17e5eb4703f867c597fb852d79c597c9f45be3fa4974dc728321');
      assert.deepEqual([...new Set(guide.match(/trade-3\.\d/g))], [info.rules]);
      assert.ok(!Object.hasOwn(info, 'arbitrator'));
      assert.doesNotMatch(instructions + tools[1].description, /arbitrator|execute a decision/);
      const { space } = await s.open();
      await refused(s, s.owner, {
        op: 'challenge', space, base: 0, delivery: 0, agreement: 'a'.repeat(64), evidence: [], reason: 'Review',
      }, 'INVALID');
      continue;
    }
    assert.deepEqual(info, {
      v: 1, provider: s.provider, rules: 'trade-3.3', reviewer: s.reviewer.address,
      policy: info.policy, simulation: true, ledger: info.ledger, arbitrator: s.arbitrator.address,
    });
    assert.match(info.ledger, /^[a-f0-9]{32}$/);
    assert.match(info.policy, /inspect.*retained.*mandatory.*reviewer is read-only.*human arbitrator.*voluntary.*100.*explicit execution/);
    assert.equal(serverInfo.version, '3.3');
    assert.equal(hash(guide), '141081dca5356ee5013b9c6b2ee9dc3293b037bb7ade1cd7adabfb86767da0ef');
    for (const text of [instructions, tools[1].description]) assert.match(text, /human arbitrator.*execution/);
    assert.doesNotMatch(guide, /trade-3\.[12]|\p{Script=Han}/u);
    assert.match(guide, /40\.80.*58\.80.*41\.20.*59\.40/);
    assert.match(guide, /pending\.payer.*pending\.reference/);
    assert.match(guide, /withdraw it before executing.*confirm the full refund.*`decline`.*cancellation seq/);
    const asset = await send(s.origin, '/web/dispute.mjs');
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.ok(asset.text === await readFile(new URL('../../web/dispute.mjs', import.meta.url), 'utf8'));
    assert.equal((await send(s.origin, '/store/dispute.mjs')).status, 404);
    assert.equal((await send(s.origin, '/v1/execute')).status, 404);
  }
});

async function funded(t, role) {
  const s = await site(t, mode);
  const { space } = await s.open(role);
  const [buyer, seller] = role === 'buyer' ? [s.owner, s.guest] : [s.guest, s.owner];
  const deal = () => s.act(buyer, { op: 'deal', space }, true);
  const guide = (await send(s.origin, '/SKILL.md')).text;
  const action = JSON.parse(guide.match(/\{"op":"offer",[^\n]+\}/)[0]);
  action.space = space;
  const { seq } = await s.act(seller, action, true);
  const initial = await deal();
  assert.equal(initial.dispute, null);
  const bound = {
    provider: s.provider, ledger: initial.ledger, buyer: buyer.address, seller: seller.address, seq, action,
  };
  const agreement = await digest(agreementBytes({ ...bound, arbitrator: s.arbitrator.address }));
  assert.equal(initial.offer.agreement, agreement);
  await refused(s, buyer, { op: 'approve', space, agreement: await digest(agreementBytes(bound)) }, 'CONFLICT');
  const terms = { space, agreement };
  await s.act(buyer, { op: 'approve', ...terms });
  await s.act(seller, { op: 'approve', ...terms }, true);
  await s.act(buyer, { op: 'fund', ...terms, amount: 10200, currency: 'USD', payee: seller.address });
  assert.equal((await deal()).phase, 'funded');
  return { s, buyer, seller, deal, terms, action, seq };
}

test('referral gates human access, a challenge freezes fulfillment and mutual execution costs no advance', async t => {
  const { s, buyer, seller, deal, terms, action } = await funded(t, 'seller');
  const { arbitrator, reviewer } = s;
  const { space } = terms;
  const read = { op: 'history', space, after: 0 };
  await refused(s, arbitrator, read);
  assert.deepEqual(await s.act(arbitrator, list), { spaces: [], next: null });
  await s.act(reviewer, read, true);
  const file = newId();
  const evidence = [];
  let delivery = 0;
  for (const base of [0, 1]) {
    const text = base ? 'Second revision' : 'Initial translation';
    const put = await s.act(seller, {
      op: 'put', space, file, base, name: 'page.txt', content: Buffer.from(text).toString('base64'),
    }, base === 1);
    evidence.push(put.seq);
    const files = [{ file, version: put.version, digest: put.digest }];
    delivery = (await s.act(seller, { op: 'deliver', ...terms, base: delivery, note: '', files })).seq;
  }
  const challenge = { op: 'challenge', ...terms, base: 0, delivery, reason: 'A paragraph is missing.', evidence };
  const agent = await generateIdentity();
  await s.act(buyer, { op: 'grant', space, agent: agent.address, until: Date.now() + 60_000 });
  await refused(s, agent, challenge, 'DENIED', { as: buyer.address });
  const { seq } = await s.act(buyer, challenge, true);
  const current = { ...terms, case: seq };
  await refused(s, buyer, { op: 'accept', ...terms, delivery }, 'CONFLICT');
  await refused(s, arbitrator, { op: 'say', space, text: 'Ordinary participant message' });
  await refused(s, arbitrator, { op: 'audit', space, after: 0 });
  assert.equal((await s.act(arbitrator, list, true)).spaces[0].space, space);
  for (const version of [1, 2]) {
    const get = { op: 'get', space, version, file };
    assert.deepEqual(await s.act(arbitrator, get, true), await s.act(buyer, get));
  }
  const mediate = { op: 'mediate', ...current, sellerBps: 6000, reason: 'Partial delivery.', evidence };
  await refused(s, reviewer, mediate);
  await refused(s, arbitrator, mediate, 'CONFLICT');
  await s.act(seller, { op: 'answer', ...current, reason: 'Please check both versions.', evidence });
  const packet = await s.packet(arbitrator, mediate);
  const proposal = await submit(s.origin, packet, true);
  assert.ok(proposal.ok);
  assert.deepEqual(await s.act(arbitrator, { op: 'receipt', space, target: packet.rid }), proposal.result);
  const decision = proposal.result.seq;
  const respond = { op: 'respond', ...current, proposal: decision, agree: true, reason: 'I agree.' };
  await s.act(buyer, respond);
  const execute = {
    op: 'execute', ...current, decision, sellerBps: 6000, currency: 'USD',
    buyer: buyer.address, seller: seller.address, buyerReturn: 4080, sellerReturn: 5880,
  };
  await refused(s, seller, execute, 'CONFLICT');
  await s.act(seller, respond, true);
  assert.equal((await deal()).phase, 'funded');
  await refused(s, arbitrator, execute);
  await refused(s, buyer, { ...execute, buyerReturn: 4081 }, 'CONFLICT');
  await refused(s, buyer, { ...execute, decline: seq }, 'CONFLICT');
  await s.act(buyer, execute);
  const final = await deal();
  assert.equal(final.phase, 'resolved');
  assert.deepEqual(final.settlement.allocation, allocation(action, 6000, 0, 0, false));
  await s.act(seller, { op: 'close', space });
  assert.equal((await s.act(arbitrator, read, true)).state, 'closed');
  const audit = await s.act(reviewer, { op: 'audit', space, after: 0 });
  assert.equal(audit.entries.filter(row => row.actor === arbitrator.address && row.op === 'get').length, 2);
});

async function contested(t) {
  const order = await funded(t, 'buyer');
  const { s, buyer, seller, terms, seq } = order;
  const evidence = [seq];
  const challenge = await s.act(buyer, {
    op: 'challenge', ...terms, base: 0, delivery: 0, reason: 'Delivery is missing.', evidence,
  });
  const current = { ...terms, case: challenge.seq };
  await s.act(seller, { op: 'answer', ...current, reason: 'Work is in progress.', evidence }, true);
  const proposal = await s.act(s.arbitrator, {
    op: 'mediate', ...current, sellerBps: 5000, reason: 'Split the price equally.', evidence,
  });
  const review = { ...current, proposal: proposal.seq };
  const respond = { op: 'respond', ...review, agree: false, reason: 'I dispute the split.' };
  const deposit = payer => ({ op: 'deposit', ...review, payer: payer.address, amount: 100, currency: 'USD' });
  await s.act(buyer, respond);
  await refused(s, buyer, deposit(buyer), 'CONFLICT');
  await s.act(seller, { ...respond, agree: true, reason: 'I agree.' }, true);
  await refused(s, seller, deposit(buyer));
  await s.act(buyer, deposit(buyer), true);
  assert.equal((await order.deal()).dispute.deposits.length, 1);
  const ruling = { op: 'rule', ...review, sellerBps: 6000, reason: 'Credit the partial work.', evidence };
  await refused(s, s.arbitrator, ruling, 'CONFLICT');
  return { ...order, current, ruling, second: deposit(seller) };
}

test('a joint refund returns one confirmed advance without a ruling', async t => {
  const { s, buyer, seller, terms, deal, action, second } = await contested(t);
  const { seq } = await s.act(seller, { op: 'cancel', ...terms }, true);
  await s.act(buyer, {
    op: 'refund', ...terms, request: seq, amount: 10200, currency: 'USD', payee: buyer.address,
  });
  const final = await deal();
  assert.equal(final.phase, 'refunded');
  assert.deepEqual(final.settlement.allocation, allocation(action, 0, 100, 0, false));
  await refused(s, seller, second, 'CONFLICT');
});

test('only an express, current refusal can accompany execution and survive an interrupted transfer', async t => {
  const { s, buyer, seller, deal, terms, action, current, ruling, second } = await contested(t);
  const { space } = terms;
  await s.act(seller, second);
  const { seq: decision } = await s.act(s.arbitrator, ruling, true);
  const execute = {
    op: 'execute', ...current, decision, sellerBps: 6000, currency: 'USD',
    buyer: buyer.address, seller: seller.address, buyerReturn: 4120, sellerReturn: 5940,
  };
  const cancel = { op: 'cancel', ...terms };
  const previous = await s.act(seller, cancel);
  await s.act(seller, { op: 'withdraw', ...terms, request: previous.seq });
  const { seq: decline } = await s.act(seller, cancel, true);
  await refused(s, buyer, execute, 'CONFLICT');
  await refused(s, buyer, { ...execute, decline: previous.seq }, 'CONFLICT');
  await refused(s, seller, { ...execute, decline });
  await refused(s, buyer, { ...execute, decline, decision: ruling.proposal }, 'CONFLICT');
  const start = performance.now();
  const batch = await Promise.all(Array.from({ length: 8 }, deal));
  for (const state of batch) {
    assert.equal(state.cancellation.seq, decline);
    assert.equal(state.phase, 'funded');
    assert.equal(state.dispute.deposits.length, 2);
    assert.equal(state.settlement, null);
  }
  const size = Buffer.byteLength(JSON.stringify(batch[0]));
  t.diagnostic('Eight concurrent signed MCP reads took ' + (performance.now() - start).toFixed(1)
    + ' ms. One deal snapshot was ' + size + ' bytes.');

  const signed = await s.packet(buyer, { ...execute, decline });
  const offline = s.escrowDir + '-offline';
  let pending, recorded;
  await rename(s.escrowDir, offline);
  try {
    recorded = await submit(s.origin, signed, true);
    assert.ok(recorded.ok);
    const state = await deal();
    pending = state.pending;
    assert.equal(pending.seq, recorded.result.seq);
    assert.equal(pending.op, 'execute');
    assert.equal(state.phase, 'funded');
    assert.equal(state.cancellation, null);
    assert.equal(state.settlement, null);
    await refused(s, seller, cancel, 'CONFLICT');
    await s.close();
  } finally {
    await rename(offline, s.escrowDir);
  }

  const next = await s.reopen();
  assert.equal(next.provider, s.provider);
  async function resume(input, mcp = false) {
    const reply = await submit(next.origin, await s.packet(seller, { space, ...input }), mcp);
    assert.ok(reply.ok, reply.error);
    return reply.result;
  }
  assert.deepEqual((await resume({ op: 'deal' })).pending, pending);
  const before = performance.now();
  await resume({ op: 'reconcile', target: pending.reference }, true);
  t.diagnostic('Local execution recovery took ' + (performance.now() - before).toFixed(1) + ' ms.');
  const final = await resume({ op: 'deal' });
  assert.equal(final.phase, 'resolved');
  assert.equal(final.pending, null);
  assert.equal(final.cancellation, null);
  assert.equal(final.settlement.reference, pending.reference);
  assert.deepEqual(final.settlement.allocation, allocation(action, 6000, 100, 100, true));
  assert.ok(!Object.hasOwn(final.settlement, 'decline'));
  assert.deepEqual(await submit(next.origin, signed), recorded);
  const { events } = await resume({ op: 'history', after: 0 }, true);
  assert.deepEqual(events.filter(event => event.op === 'execute').map(event => event.data.decline), [decline]);
  assert.deepEqual(events.filter(event => event.op === 'settled').map(event => event.data.op),
    ['fund', 'deposit', 'deposit', 'execute']);
});
