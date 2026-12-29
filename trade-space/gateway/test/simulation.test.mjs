import assert from 'node:assert/strict';
import { readFile, rename } from 'node:fs/promises';
import test from 'node:test';
import * as client from '../../protocol/client.mjs';
import { create, post, rpc, send, site, submit, version } from './local.mjs';

const rules = 'trade-3.2';
const prices = {
  amount: 100000, currency: 'USD', plan: 'standard', escrowBps: 5000, platformBps: 5000,
  payment: 'bank', payout: 'bank',
};
const baseOffer = { op: 'offer', base: 0, terms: 'Translate both pages.', files: [], ...prices };

async function rejected(s, identity, action, options) {
  const signed = await s.packet(identity, action, options);
  const response = await post(s.origin, '/v1/action', signed);
  const body = response.json();
  const codes = { INVALID: 400, DENIED: 403, NOT_FOUND: 404, CONFLICT: 409, EXPIRED: 410, LIMIT: 429 };
  assert.ok(Object.hasOwn(codes, body.error), action.op);
  assert.equal(response.status, codes[body.error]);
  assert.deepEqual(body, { ok: false, error: body.error });
  assert.deepEqual(await submit(s.origin, signed, true), body);
  return body.error;
}

async function readDeal(s, space) {
  const packet = await s.packet(s.owner, { op: 'deal', space });
  const http = await submit(s.origin, packet);
  assert.ok(http.ok);
  assert.deepEqual(await submit(s.origin, packet, true), http);
  return http.result;
}

async function approved(s, role = 'buyer', price = prices) {
  const { space } = await s.open(role);
  const [buyer, seller] = role === 'buyer' ? [s.owner, s.guest] : [s.guest, s.owner];
  const action = { ...baseOffer, ...price, space };
  const { seq } = await s.act(seller, action, true);
  const state = await readDeal(s, space);
  assert.equal(state.phase, 'negotiation');
  assert.deepEqual(state.approved, []);
  assert.equal(state.buyer, buyer.address);
  assert.equal(state.seller, seller.address);
  const { agreement, quote } = state.offer;
  assert.deepEqual(quote, client.quote(action));
  const bytes = client.agreementBytes({
    provider: s.provider, ledger: state.ledger, buyer: buyer.address, seller: seller.address, seq, action,
  });
  assert.equal(agreement, await client.digest(bytes));
  const approval = { op: 'approve', space, agreement };
  const fund = {
    op: 'fund', space, agreement, amount: quote.buyerTotal, currency: price.currency, payee: seller.address,
  };
  await s.act(buyer, approval);
  await rejected(s, buyer, fund);
  await s.act(seller, approval, true);
  assert.equal((await readDeal(s, space)).approved.length, 2);
  return { space, buyer, seller, agreement, quote, fund };
}

test('a conversation provider cannot accept a simulated invitation, snapshot or order', async t => {
  const old = await site(t);
  const info = (await send(old.origin, '/v1/provider')).json();
  assert.equal(info.rules, 'trade-3.1');
  assert.ok(!Object.hasOwn(info, 'simulation') && !Object.hasOwn(info, 'ledger'));
  await rejected(old, old.owner, { ...create, rules });
  const { space } = await old.open();
  assert.equal(await rejected(old, old.owner, { ...baseOffer, space }), 'INVALID');
  assert.equal(await rejected(old, old.owner, { op: 'deal', space }), 'INVALID');
  const history = await old.act(old.owner, { op: 'history', space, after: 0 });
  assert.deepEqual(history.events.map(event => event.op), ['create', 'request', 'admit']);
});

test('HTTP and MCP describe one pinned simulation with two tools and no public ledger path', async t => {
  const s = await site(t, { simulation: true });
  const info = (await send(s.origin, '/v1/provider')).json();
  assert.deepEqual(info, {
    v: 1, provider: s.provider, rules, reviewer: s.reviewer.address, policy: info.policy,
    simulation: true, ledger: info.ledger,
  });
  assert.match(info.ledger, /^[a-f0-9]{32}$/);
  assert.notEqual(info.ledger, s.provider);
  assert.match(info.policy, /operator.*admission|admission.*operator/i);
  assert.match(info.policy, /inspect.*after closure.*retained for the life of this store/);
  assert.match(info.policy, /Simulation only.*mandatory.*both owners.*acceptance.*release.*refund.*fees/i);
  const guide = (await send(s.origin, '/SKILL.md')).text;
  assert.match(guide, /mandatory.*formal work/);
  assert.match(guide, /101100.*98900/);
  assert.match(guide, /pending.reference.*ledger first/);
  for (const protocolVersion of [version, '2025-06-18', '2025-03-26']) {
    const init = await rpc(s.origin, 'initialize', {
      capabilities: {}, protocolVersion, clientInfo: { name: 'local', version: '1' },
    }, 1, protocolVersion);
    assert.equal(init.json().result.serverInfo.version, '3.2');
    assert.match(init.json().result.instructions, /Simulation only/);
    const list = await rpc(s.origin, 'tools/list', {}, 2, protocolVersion);
    const { tools } = list.json().result;
    assert.deepEqual(tools.map(tool => tool.name), ['describe', 'trade']);
    assert.equal(tools[1].annotations.readOnlyHint, false);
    assert.match(tools[1].description, /deal.*ledger/);
    const answer = await rpc(s.origin, 'tools/call', { name: 'describe' }, 3, protocolVersion);
    const result = answer.json().result;
    assert.deepEqual(JSON.parse(result.content[0].text), { provider: info, guide });
  }
  const asset = await send(s.origin, '/web/deal.mjs');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.ok(asset.text === await readFile(new URL('../../web/deal.mjs', import.meta.url), 'utf8'));
  for (const path of ['/escrow/index.mjs', '/escrow/ledger.mjs', '/ledger.sqlite', '/web/index.html', '/v1/settle']) {
    assert.equal((await send(s.origin, path)).status, 404);
    assert.equal((await post(s.origin, path, {})).status, 404);
  }
  const old = await site(t);
  await rejected(s, s.owner, create);
  const foreign = await old.packet(old.owner, create);
  assert.deepEqual(await submit(s.origin, foreign, true), { ok: false, error: 'INVALID' });
});

test('a direct principal must approve the exact version and authorize each simulated transfer separately', async t => {
  const s = await site(t, { simulation: true });
  const { space, buyer, seller, fund, quote, agreement } = await approved(s);
  assert.equal(quote.buyerTotal, 101100);
  assert.equal(quote.sellerNet, 98900);
  const agent = await client.generateIdentity();
  await s.act(buyer, { op: 'grant', agent: agent.address, until: Date.now() + 60_000, space });
  const acting = { as: buyer.address };
  const delegated = await s.act(agent, { op: 'deal', space }, true, acting);
  assert.equal(delegated.phase, 'negotiation');
  await rejected(s, agent, fund, acting);
  await rejected(s, buyer, { ...fund, currency: 'EUR' });
  await rejected(s, buyer, { ...fund, payee: buyer.address });
  await rejected(s, buyer, { ...fund, amount: prices.amount });
  const file = client.newId();
  async function revise(base, text) {
    const bytes = Buffer.from(text);
    const packet = { op: 'put', space, file, base, name: 'translation.txt', content: bytes.toString('base64') };
    const saved = await s.act(seller, packet, base % 2 === 0);
    assert.equal(saved.digest, await client.digest(bytes));
    return { file, version: saved.version, digest: saved.digest };
  }
  const draft = await revise(0, 'Negotiation sample');
  const delivery = { op: 'deliver', agreement, space, base: 0, note: 'First revision', files: [draft] };
  await rejected(s, seller, delivery);
  const before = performance.now();
  const receipt = await s.act(buyer, fund, true);
  t.diagnostic('Local simulated funding took ' + (performance.now() - before).toFixed(1) + ' ms.');
  assert.deepEqual(Object.keys(receipt).sort(), ['seq', 'space']);
  const funded = await readDeal(s, space);
  assert.equal(funded.phase, 'funded');
  assert.equal(funded.funding.ledger, funded.ledger);
  assert.equal(funded.funding.op, 'fund');
  assert.equal(funded.funding.amount, prices.amount);
  await rejected(s, seller, { ...baseOffer, space, base: funded.offer.seq });
  await rejected(s, seller, delivery);
  const firstFile = await revise(1, 'A northern light.');
  const first = await s.act(seller, { ...delivery, files: [firstFile] });
  const correction = await revise(2, 'The northern lights.');
  const second = await s.act(seller, {
    ...delivery, base: first.seq, note: 'Revised translation', files: [correction],
  }, true);
  const accept = { op: 'accept', agreement, space, delivery: second.seq };
  const release = {
    ...accept, op: 'release', payee: seller.address, currency: prices.currency, amount: quote.sellerNet,
  };
  await rejected(s, buyer, { ...accept, delivery: first.seq });
  await rejected(s, buyer, release);
  await s.act(buyer, accept);
  const accepted = await readDeal(s, space);
  assert.equal(accepted.accepted, second.seq);
  assert.deepEqual(accepted.delivery.files, [correction]);
  assert.equal(accepted.phase, 'funded');
  assert.equal(accepted.settlement, null);
  await rejected(s, agent, release, acting);
  await rejected(s, seller, release);
  const signed = await s.packet(buyer, release);
  const start = performance.now();
  const saved = await submit(s.origin, signed, true);
  t.diagnostic('Local simulated release took ' + (performance.now() - start).toFixed(1) + ' ms.');
  assert.ok(saved.ok);
  assert.deepEqual(await submit(s.origin, signed), saved);
  const final = await readDeal(s, space);
  assert.equal(final.phase, 'released');
  assert.equal(final.settlement.delivery, second.seq);
  assert.equal(final.settlement.amount, prices.amount);
  assert.deepEqual(final.settlement.quote, quote);
  const history = await s.act(s.reviewer, { op: 'history', space, after: 0 }, true);
  assert.deepEqual(history.events.filter(event => event.op === 'settled').map(event => event.data.op),
    ['fund', 'release']);
  await s.act(seller, { op: 'close', space });
  assert.deepEqual(await s.act(s.reviewer, { op: 'deal', space }), final);
  for (const ref of [firstFile, correction]) {
    const fileData = await s.act(s.reviewer, { op: 'get', space, file, version: ref.version }, true);
    assert.equal(await client.digest(Buffer.from(fileData.content, 'base64')), ref.digest);
  }
});

test('an unreachable ledger leaves one recoverable reference across restart and a paused mutual refund', async t => {
  const s = await site(t, { simulation: true });
  const { space, buyer, seller, fund, quote, agreement } = await approved(s, 'seller', {
    ...prices, amount: 100005, currency: 'CNY', plan: 'flat', escrowBps: 3333, platformBps: 7229,
    payment: 'card', payout: 'fast',
  });
  const unavailable = s.escrowDir + '-offline';
  const original = await s.packet(buyer, fund);
  let pending;
  await rename(s.escrowDir, unavailable);
  try {
    const command = await submit(s.origin, original);
    assert.ok(command.ok);
    const state = await readDeal(s, space);
    pending = state.pending;
    assert.equal(pending.seq, command.result.seq);
    assert.equal(pending.op, 'fund');
    assert.equal(state.phase, 'negotiation');
    assert.equal(state.funding, null);
    assert.deepEqual(await submit(s.origin, original, true), command);
    await rejected(s, seller, { op: 'close', space });
    await rejected(s, buyer, { op: 'cancel', space, agreement });
    await s.close();
  } finally {
    await rename(unavailable, s.escrowDir);
  }
  const resumed = await s.reopen();
  assert.equal(resumed.provider, s.provider);
  const next = { ...s, origin: resumed.origin };
  const act = async (actor, action, mcp = false) => {
    const result = await submit(next.origin, await s.packet(actor, { space, ...action }), mcp);
    assert.ok(result.ok, result.error);
    return result.result;
  };
  assert.deepEqual((await readDeal(next, space)).pending, pending);
  await act(seller, { op: 'reconcile', target: pending.reference }, true);
  const funded = await readDeal(next, space);
  assert.equal(funded.phase, 'funded');
  assert.equal(funded.funding.reference, pending.reference);
  assert.equal(funded.pending, null);
  await act(seller, { op: 'pause', agreement });
  await rejected(next, buyer, { op: 'resume', space, agreement });
  const previous = await act(seller, { op: 'cancel', agreement });
  await rejected(next, buyer, { op: 'withdraw', space, agreement, request: previous.seq });
  await act(seller, { op: 'withdraw', agreement, request: previous.seq });
  const cancel = await act(buyer, { op: 'cancel', agreement }, true);
  const refund = { op: 'refund', space, agreement, request: cancel.seq, amount: quote.buyerTotal,
    currency: fund.currency, payee: buyer.address };
  await rejected(next, buyer, refund);
  await rejected(next, seller, { ...refund, request: previous.seq });
  const start = performance.now();
  await act(seller, refund, true);
  t.diagnostic('Local simulated refund took ' + (performance.now() - start).toFixed(1) + ' ms.');
  const result = await readDeal(next, space);
  assert.equal(result.phase, 'refunded');
  assert.equal(result.settlement.op, 'refund');
  assert.deepEqual(result.settlement.quote, quote);
});

test('the 3.2 guide works on both paths and long offers keep exact cross-transport paging', async t => {
  const s = await site(t, { simulation: true });
  const guide = (await send(s.origin, '/SKILL.md')).text;
  const examples = [...guide.matchAll(/\{"op":"\w+"[^{}]*\}/g)].map(match => JSON.parse(match[0]));
  const invite = examples.find(example => example.op === 'create' && example.rules === rules);
  const request = examples.find(example => example.op === 'request' && example.rules === rules);
  const offer = examples.find(example => example.op === 'offer');
  const { space } = await s.act(s.owner, invite, true);
  await s.act(s.guest, { ...request, space, creator: s.owner.address });
  await s.act(s.owner, { op: 'admit', space, candidate: s.guest.address }, true);
  const first = await s.act(s.owner, { ...offer, space });
  const { agreement, quote } = (await readDeal(s, space)).offer;
  assert.equal(quote.buyerTotal, 101100);
  assert.equal(quote.sellerNet, 98900);
  const approval = { op: 'approve', agreement, space };
  const { seq } = await s.act(s.guest, approval, true);
  let base = first.seq;
  const terms = 'x' + '\0'.repeat(8191);
  for (let i = 0; i < 40; i++) {
    const write = await s.act(s.owner, { ...offer, base, terms, space }, i % 2 === 0);
    base = write.seq;
  }
  await rejected(s, s.owner, approval);
  await rejected(s, s.owner, { ...offer, space, base: first.seq });
  assert.deepEqual((await readDeal(s, space)).approved, []);

  let after = seq;
  let largest = 0;
  const seen = [];
  do {
    const packet = await s.packet(s.guest, { op: 'history', after, space });
    const http = await post(s.origin, '/v1/action', packet);
    const mcp = await rpc(s.origin, 'tools/call', { name: 'trade', arguments: { packet } });
    assert.ok(mcp.size <= 2 * 1024 * 1024 && http.size <= 2 * 1024 * 1024);
    assert.ok(mcp.json().result.content[0].text === http.text);
    largest = Math.max(largest, mcp.size);
    const { events, next } = http.json().result;
    assert.ok(events.length > 0 && events.length < 40);
    assert.ok(events.every(event => event.op === 'offer' && event.data.terms === terms));
    seen.push(...events.map(event => event.seq));
    assert.ok(seen.length <= 40);
    after = next;
  } while (after !== null);
  assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => seq + i + 1));
  t.diagnostic('Largest escaped offer page over MCP was ' + largest + ' bytes.');
});
