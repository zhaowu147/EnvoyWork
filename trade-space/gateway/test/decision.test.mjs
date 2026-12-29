import assert from 'node:assert/strict';
import { readFile, rename } from 'node:fs/promises';
import test from 'node:test';
import {
  agreementBytes, allocation35, answerWindowMs, digest, generateIdentity, newId, quote, tariff,
} from '../../protocol/client.mjs';
import { create, list, post, rpc, send, site, submit, version } from './local.mjs';

const rules = 'trade-3.5';
const offer = guide => JSON.parse(guide.match(/\{"op":"offer",[^\n]+\}/)[0]);

async function refused(s, actor, action, codes = ['DENIED'], options) {
  const packet = await s.packet(actor, action, options);
  const mcp = await submit(s.origin, packet, true);
  assert.ok(codes.includes(mcp.error), action.op + ' returned ' + (mcp.error ?? 'success'));
  const status = { INVALID: 400, DENIED: 403, NOT_FOUND: 404, CONFLICT: 409, LIMIT: 429 };
  const http = await submit(s.origin, packet, false, status[mcp.error]);
  assert.deepEqual(http, { ok: false, error: mcp.error });
  assert.deepEqual(mcp, http);
}

test('3.5 serves one matching guide, one policy and two tools at all negotiated versions', async t => {
  const s = await site(t, { rules });
  const provider = (await send(s.origin, '/v1/provider')).json();
  const guide = (await send(s.origin, '/SKILL.md')).text;
  assert.deepEqual(provider, {
    v: 1, provider: s.provider, reviewer: s.reviewer.address, rules, policy: provider.policy,
    simulation: true, ledger: provider.ledger, arbitrator: s.arbitrator.address,
  });
  assert.match(provider.ledger, /^[a-f0-9]{32}$/);
  assert.match(provider.policy, /operator.*every event.*file version.*read-only.*retained.*closure.*escrow/);
  assert.equal(answerWindowMs, 72 * 3_600_000);
  for (const text of [provider.policy, guide]) {
    assert.match(text, /72 hours/);
    assert.match(text, /no advance or second review/i);
    assert.doesNotMatch(text, /trade-3\.[123]|\b(?:deposit|mediate|advances)\b|<!--|\p{Script=Han}/u);
  }
  assert.match(guide, /answerDue.*recent\.now/);
  assert.match(guide, /40\.80.*58\.80/);
  assert.match(guide, /allocation35.*sellerBps/);
  assert.match(guide, /1 MiB.*reserved/);
  for (const protocolVersion of [version, '2025-06-18', '2025-03-26']) {
    const init = await rpc(s.origin, 'initialize', {
      protocolVersion, clientInfo: { name: 'local', version: '1' }, capabilities: {},
    }, 1, protocolVersion);
    const { instructions, serverInfo } = init.json().result;
    assert.equal(serverInfo.version, '3.5');
    const tools = (await rpc(s.origin, 'tools/list', {}, 2, protocolVersion)).json().result.tools;
    assert.deepEqual(tools.map(tool => tool.name), ['describe', 'trade']);
    for (const text of [instructions, tools[1].description]) {
      assert.match(text, /recent.*refer.*once.*72 hours.*execution/);
    }
    const reply = await rpc(s.origin, 'tools/call', { name: 'describe' }, 3, protocolVersion);
    assert.deepEqual(JSON.parse(reply.json().result.content[0].text), { provider, guide });
  }
  for (const file of ['current', 'decision', 'receipts']) {
    const path = '/web/' + file + '.mjs';
    const asset = await send(s.origin, path);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.ok(asset.text === await readFile(new URL('../..' + path, import.meta.url), 'utf8'));
    assert.equal((await send(s.origin, path + '?extra')).status, 404);
  }
  for (const path of ['/client/receipts.mjs', '/store/current.mjs', '/store/decision.mjs', '/v1/recent', '/v1/decide']) {
    assert.equal((await send(s.origin, path)).status, 404);
    assert.equal((await post(s.origin, path, {})).status, 404);
  }
});

test('old rules cannot take the new signed actions', async t => {
  for (const options of [{}, { simulation: true }, { disputes: true }]) {
    const s = await site(t, options);
    const { space } = await s.open();
    await refused(s, s.owner, { ...create, rules }, ['INVALID']);
    await refused(s, s.owner, { op: 'recent', space, before: 0 }, ['INVALID']);
    await refused(s, s.owner, { op: 'refer', space, seqs: [1], files: [] }, ['INVALID']);
    await refused(s, s.owner, {
      op: 'decide', space, agreement: 'f'.repeat(64), case: 1, answer: 0, sellerBps: 0,
      reason: 'No delivery.', evidence: [1],
    }, ['INVALID', 'DENIED']);
  }
});

test('recent and refer check admission, grants, exact versions, paging and double-escaped size', async t => {
  const s = await site(t, { rules });
  const { owner, guest } = s;
  const { space } = await s.act(owner, { ...create, rules });
  const latest = { op: 'recent', space, before: 0 };
  const select = { op: 'refer', space, seqs: [1], files: [] };
  for (const action of [latest, select]) await refused(s, owner, action);
  const applicant = await generateIdentity();
  const request = { op: 'request', creator: owner.address, space, rules };
  const hidden = await s.act(applicant, request);
  await s.act(guest, request, true);
  await s.act(owner, { op: 'admit', space, candidate: guest.address });
  await refused(s, s.arbitrator, latest);
  await refused(s, applicant, select);
  await refused(s, guest, { ...select, seqs: [1, hidden.seq] }, ['NOT_FOUND']);
  const agent = await generateIdentity();
  const grant = { as: owner.address };
  await s.act(owner, { op: 'grant', space, agent: agent.address, until: Date.now() + 60_000 });
  const file = newId();
  const files = [];
  const revisions = [];
  for (let base = 0; base < 24; base++) {
    const put = await s.act(guest, {
      op: 'put', space, file, base, name: 'sample.txt', content: Buffer.from('revision ' + base).toString('base64'),
    }, base % 2 === 0);
    files.push({ file, version: put.version, digest: put.digest });
    revisions.push(put.seq);
  }
  const refs = { ...select, seqs: [revisions[0]], files };
  const selection = await s.act(agent, refs, true, grant);
  assert.deepEqual(selection.events.map(e => e.seq), revisions);
  await refused(s, owner, { ...select, files: [{ ...files[0], digest: files[1].digest }] }, ['CONFLICT']);
  await s.act(owner, { op: 'revoke', space, agent: agent.address });
  for (const action of [latest, refs]) await refused(s, agent, action, ['DENIED'], grant);

  const text = 'a' + '\0'.repeat(8191);
  for (let seq = 31; seq <= 109; seq++) {
    const item = await s.act(guest, { op: 'say', space, text: seq > 89 ? text : 'Progress' });
    assert.equal(item.seq, seq);
    if ([39, 40, 41, 109].includes(seq)) {
      const first = await s.act(owner, latest, true);
      assert.equal(first.events.length, 20);
      assert.equal(first.events.at(-1).seq, seq);
      assert.equal(first.next, seq - 19);
      assert.equal(first.capacity.eventsLeft, 4096 - seq);
      assert.equal(first.capacity.reserved, false);
      const older = await s.act(owner, { ...latest, before: first.next });
      assert.equal(older.events.at(-1).seq, first.next - 1);
      assert.ok(!older.events.some(e => e.seq === hidden.seq));
      assert.equal((await s.act(owner, refs)).events.at(-1).seq, revisions.at(-1));
    }
  }
  const seqs = Array.from({ length: 12 }, (_, i) => 109 - i);
  for (const action of [latest, { ...refs, seqs }]) {
    const packet = await s.packet(owner, action);
    const http = await submit(s.origin, packet);
    const reply = await rpc(s.origin, 'tools/call', { name: 'trade', arguments: { packet } });
    assert.ok(reply.size < 2 * 1024 * 1024);
    const mcp = JSON.parse(reply.json().result.content[0].text);
    assert.ok(http.ok && mcp.ok);
    assert.deepEqual(mcp.result.events.map(e => e.seq), http.result.events.map(e => e.seq));
    assert.equal(mcp.result.events.length, action === latest ? 20 : 36);
    assert.ok(mcp.result.events.filter(e => e.op === 'say').every(e => e.data.text === text));
    t.diagnostic(action.op + ' encoded MCP bytes: ' + reply.size);
  }
});

async function openCase(t, role) {
  const s = await site(t, { rules });
  const { space } = await s.open(role);
  const [buyer, seller] = role === 'buyer' ? [s.owner, s.guest] : [s.guest, s.owner];
  const deal = () => s.act(buyer, { op: 'deal', space });
  const recent = () => s.act(seller, { op: 'recent', space, before: 0 }, true);
  const action = { ...offer((await send(s.origin, '/SKILL.md')).text), space };
  const first = await s.act(seller, { ...action, terms: 'Unrevised offer' });
  action.base = first.seq;
  const { seq } = await s.act(seller, action, true);
  const initial = await deal();
  assert.equal(initial.dispute, null);
  const binding = {
    provider: s.provider, ledger: initial.ledger, arbitrator: s.arbitrator.address,
    buyer: buyer.address, seller: seller.address, seq, action,
  };
  const agreement = await digest(agreementBytes({ ...binding, rules }));
  assert.equal(initial.offer.agreement, agreement);
  assert.deepEqual(initial.offer.quote, quote(action));
  await refused(s, buyer, { op: 'approve', space, agreement: await digest(agreementBytes(binding)) }, ['CONFLICT']);
  const order = { space, agreement };
  await s.act(buyer, { op: 'approve', ...order });
  await s.act(seller, { op: 'approve', ...order }, true);
  assert.equal((await recent()).capacity.canFund, true);
  await s.act(buyer, { op: 'fund', ...order, amount: 10200, currency: 'USD', payee: seller.address });
  assert.equal((await recent()).capacity.reserved, true);
  const file = newId();
  let delivery = 0;
  for (const base of [0, 1]) {
    const put = await s.act(seller, {
      op: 'put', space, file, base, name: 'page.txt', content: Buffer.from('Page ' + base).toString('base64'),
    }, true);
    const files = [{ file, version: put.version, digest: put.digest }];
    delivery = (await s.act(seller, { op: 'deliver', ...order, base: delivery, note: '', files })).seq;
  }
  assert.equal((await recent()).capacity.reserved, false);
  await s.act(seller, { op: 'pause', ...order });
  const evidence = [seq, delivery];
  const opened = await s.act(buyer, {
    op: 'challenge', ...order, delivery, evidence, base: 0, reason: 'Check the agreed pages.',
  }, true);
  const { dispute } = await deal();
  const event = (await recent()).events.at(-1);
  assert.equal(dispute.answerDue, event.at + answerWindowMs);
  assert.equal(event.data.answerDue, dispute.answerDue);
  const current = { ...order, case: opened.seq };
  const decide = { op: 'decide', ...current, answer: 0, sellerBps: 6000, reason: 'Partial delivery.', evidence };
  return { s, buyer, seller, order, deal, action, current, decide, dispute };
}

test('server time gates the single decision at the exact deadline without implying a transfer', async t => {
  const { s, decide, dispute, deal } = await openCase(t, 'seller');
  t.mock.timers.enable({ apis: ['Date'], now: dispute.answerDue - 1 });
  await refused(s, s.arbitrator, decide, ['CONFLICT']);
  const activity = async () => (await s.act(s.arbitrator, list, true)).spaces[0].activity;
  assert.equal((await activity()).step, 'answer');
  t.mock.timers.tick(1);
  assert.equal((await activity()).step, 'decision');
  const receipt = await s.act(s.arbitrator, decide, true);
  const state = await deal();
  assert.equal(state.dispute.ruling.seq, receipt.seq);
  assert.equal(state.dispute.ruling.answer, 0);
  assert.equal(state.phase, 'funded');
  assert.equal(state.pending, null);
  assert.equal(state.settlement, null);
  await refused(s, s.arbitrator, decide, ['CONFLICT']);
});

test('a late answer defeats a stale ruling and a separately signed execution recovers once', async t => {
  const { s, buyer, seller, order, current, decide, dispute, action, deal } = await openCase(t, 'buyer');
  const { space } = order;
  const { arbitrator, reviewer } = s;
  const { evidence } = decide;
  const old = { ...current, proposal: dispute.seq };
  for (const [actor, command] of [
    [buyer, { op: 'deposit', ...old, amount: tariff.legacyAdvance, payer: buyer.address, currency: 'USD' }],
    [seller, { op: 'respond', ...old, agree: true, reason: 'Obsolete' }],
    [arbitrator, { op: 'mediate', ...current, evidence, reason: 'Obsolete', sellerBps: 5000 }],
    [arbitrator, { op: 'rule', ...old, evidence, reason: 'Obsolete', sellerBps: 5000 }],
  ]) await refused(s, actor, command, ['INVALID']);
  const refs = { op: 'refer', space, seqs: evidence, files: [] };
  await s.act(reviewer, refs, true);
  await s.act(arbitrator, { op: 'recent', space, before: 0 });
  await s.act(arbitrator, refs);
  await refused(s, reviewer, decide);

  t.mock.timers.enable({ apis: ['Date'], now: dispute.answerDue + 1 });
  const stale = await s.packet(arbitrator, decide);
  const answer = await s.act(seller, { op: 'answer', ...current, reason: 'See the second version.', evidence });
  assert.deepEqual(await submit(s.origin, stale, true), { ok: false, error: 'CONFLICT' });
  const final = { ...decide, answer: answer.seq };
  for (const seq of evidence) await refused(s, arbitrator, { ...final, evidence: [seq] }, ['CONFLICT']);
  const ruling = await s.packet(arbitrator, final);
  const saved = await submit(s.origin, ruling);
  assert.ok(saved.ok);
  assert.deepEqual(await s.act(arbitrator, { op: 'receipt', space, target: ruling.rid }, true), saved.result);
  assert.equal((await deal()).dispute.ruling.answer, answer.seq);
  await refused(s, arbitrator, final, ['CONFLICT']);
  const request = await s.act(seller, { op: 'cancel', ...order });
  assert.equal((await s.act(buyer, list)).spaces[0].activity.step, 'execution');
  const execute = {
    op: 'execute', ...current, decision: saved.result.seq, sellerBps: 6000, currency: 'USD',
    buyer: buyer.address, seller: seller.address, buyerReturn: 4080, sellerReturn: 5880,
  };
  await refused(s, buyer, execute, ['CONFLICT']);
  await refused(s, arbitrator, { ...execute, decline: request.seq });
  const packet = await s.packet(buyer, { ...execute, decline: request.seq });
  const offline = s.escrowDir + '-offline';
  let receipt, pending;
  await rename(s.escrowDir, offline);
  try {
    receipt = await submit(s.origin, packet, true);
    assert.ok(receipt.ok);
    pending = (await deal()).pending;
    assert.equal(pending.seq, receipt.result.seq);
    assert.equal(pending.op, 'execute');
    await s.close();
  } finally {
    await rename(offline, s.escrowDir);
  }
  const next = await s.reopen();
  async function read(actor, input) {
    const response = await submit(next.origin, await s.packet(actor, { space, ...input }), true);
    assert.ok(response.ok, response.error);
    return response.result;
  }
  assert.deepEqual((await read(seller, { op: 'deal' })).pending, pending);
  const start = performance.now();
  await read(seller, { op: 'reconcile', target: pending.reference });
  t.diagnostic('Execution recovery in ms: ' + (performance.now() - start).toFixed(1));
  assert.deepEqual(await submit(next.origin, packet), receipt);
  const state = await read(buyer, { op: 'deal' });
  assert.equal(state.phase, 'resolved');
  assert.equal(state.settlement.reference, pending.reference);
  assert.deepEqual(state.settlement.allocation, allocation35(action, 6000));
  for (const key of ['proposal', 'buyerDeposit', 'sellerDeposit', 'decline']) {
    assert.ok(!Object.hasOwn(state.settlement, key));
  }
  await read(buyer, { op: 'close' });
  const { events } = await read(arbitrator, { op: 'history', after: 0 });
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data.op), ['fund', 'execute']);
  const { entries } = await read(reviewer, { op: 'audit', after: 0 });
  for (const op of ['recent', 'refer', 'history']) assert.ok(entries.some(e => e.op === op && e.actor === arbitrator.address));
});
