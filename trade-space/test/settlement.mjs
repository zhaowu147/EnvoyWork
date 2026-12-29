// Independent local exercise. All actions go through the public interfaces.
// Stop the operator before opening the simulator for read-only inspection.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cli, connect, loseReply, newParty, refuseOpen, service } from './wire.mjs';

const rules = 'trade-3.2';
const work = join(process.cwd(), 'work');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reference = /^[0-9a-f]{32}$/;
const reject = ['CONFLICT', 'DENIED', 'INVALID', 'NOT_FOUND'];
const report = {
  ok: false, phase: 'start', roles: 0, http: 0, mcp: 0, responses: 0, responseBytes: 0, refusals: 0,
  pending: 0, reconciled: 0, lostReplies: 0, ledgerReads: 0, released: 0, refunded: 0,
  journalRows: 0, tradeBytes: 0, ledgerBytes: 0, verifiedBytes: 0,
};
const durations = [];
const prices = [
  // Expected totals were worked out separately from the shipped quote function.
  [{ amount: 100000, currency: 'USD', plan: 'standard', escrowBps: 5000, platformBps: 5000,
    payment: 'bank', payout: 'bank' }, [2000, 200, 0, 0, 1000, 100, 101100, 98900]],
  [{ amount: 10851, currency: 'EUR', plan: 'flat', escrowBps: 3333, platformBps: 7525,
    payment: 'card', payout: 'fast' }, [500, 200, 109, 54, 167, 151, 11278, 10415]],
  [{ amount: 100075, currency: 'CNY', plan: 'standard', escrowBps: 2500, platformBps: 3333,
    payment: 'card', payout: 'fast' }, [2002, 200, 1001, 500, 501, 67, 101644, 97941]],
];

function checkQuotes(client) {
  const dir = join(work, 'quotes');
  mkdirSync(dir, { mode: 0o700 });
  for (const [price, expected] of prices) {
    const value = client.quote(price);
    assert.deepEqual(Object.keys(value), ['escrowFee', 'platformFee', 'paymentFee', 'payoutFee',
      'buyerEscrow', 'buyerPlatform', 'buyerTotal', 'sellerNet']);
    assert.deepEqual(Object.values(value), expected);
    assert.equal(value.buyerTotal - value.sellerNet,
      value.escrowFee + value.platformFee + value.paymentFee + value.payoutFee);
    assert.deepEqual(cli(dir, ['quote'], JSON.stringify(price)).result, value);
  }
}

function storeBytes(dir) {
  return readdirSync(dir).reduce((sum, file) => sum + statSync(join(dir, file)).size, 0);
}

// A white-box accounting cross-check in the test process only. All service
// processes have stopped. No entry is written, repaired or synthesized here.
function checkJournal(host, funding, settlement) {
  assert.equal(host.site, null);
  const db = new DatabaseSync(join(host.escrow, 'ledger.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT reference, buyer, held, seller,
      escrow_fee, platform_fee, payment_fee, payout_fee FROM entries
      ORDER BY CASE stage WHEN 'fund' THEN 0 ELSE 1 END`).all();
    assert.equal(rows.length, 2);
    const q = funding.quote;
    const { escrowFee, platformFee, paymentFee, payoutFee, buyerTotal, sellerNet } = q;
    const debit = [-buyerTotal, sellerNet, 0, escrowFee, platformFee, paymentFee, payoutFee];
    const payout = [0, -sellerNet, sellerNet, 0, 0, 0, 0];
    const expected = settlement.op === 'refund' ? debit.map(n => -n || 0) : payout;
    for (const [row, receipt, amounts] of [[rows[0], funding, debit], [rows[1], settlement, expected]]) {
      assert.equal(row.reference, receipt.reference);
      const values = Object.values(row).slice(1);
      assert.deepEqual(values, amounts);
      assert.equal(values.reduce((sum, n) => sum + n, 0), 0);
      report.journalRows++;
    }
    assert.equal(db.prepare('SELECT holds FROM ledger').get().holds, 0);
  } finally {
    db.close();
  }
}

async function pages(actor, op, space) {
  const rows = [];
  let after = 0;
  for (let n = 0; n < 8; n++) {
    const page = await actor.act({ op, space, after });
    const items = op === 'history' ? page.events : page.entries;
    assert.ok(items.length <= 40);
    for (const item of items) {
      assert.ok(item.seq > after);
      after = item.seq;
      rows.push(item);
    }
    if (page.next === null) return rows;
    assert.ok(items.length);
    assert.equal(page.next, after);
  }
  assert.fail('Too many pages');
}

function newOperator(client, role, openEscrow) {
  const dir = join(work, role + '-trade');
  const escrow = join(work, role + '-ledger');
  const host = { client, dir, escrow };
  async function start(reviewer, mode) {
    host.site = await service(dir, reviewer, mode, escrow);
    host.wire = connect(host.site, report);
    const info = await host.wire.discover(reviewer, true);
    if (mode === 'existing') {
      assert.equal(info.provider, host.provider);
      assert.equal(info.ledger, host.ledger);
    } else {
      host.provider = info.provider;
      host.ledger = info.ledger;
    }
  }
  async function stop(signal) {
    const active = host.site;
    host.site = null;
    if (active) await active.stop(signal);
  }
  function inspect(target, expected) {
    assert.equal(host.site, null);
    const ledger = openEscrow({ dir: escrow, mode: 'existing', provider: host.provider });
    try {
      assert.equal(ledger.id, host.ledger);
      assert.deepEqual(ledger.lookup(target), expected);
      report.ledgerReads++;
    } finally {
      ledger.close();
    }
  }
  return Object.assign(host, { start, stop, inspect });
}

async function room(creator, person, role) {
  const created = await creator.act({ op: 'create', title: 'Garden guide translation', role, rules });
  const { space } = created;
  const preview = await person.act({ op: 'preview', space });
  assert.deepEqual(preview, { space, rules, creator: creator.address, role, expires: created.expires });
  await person.act({ op: 'request', space, creator: creator.address, rules });
  await person.refuse({ op: 'deal', space });
  await creator.act({ op: 'admit', space, candidate: person.address });
  return space;
}

async function revision(actor, space, file, base, bytes) {
  const put = { op: 'put', space, file, base, name: 'garden.txt', content: bytes.toString('base64') };
  const result = await actor.act(put);
  assert.deepEqual(result, { space, seq: result.seq, file, version: base + 1, digest: hash(bytes) });
  return { file, version: result.version, digest: result.digest };
}

async function readFile(actor, space, file, version, bytes) {
  const value = await actor.act({ op: 'get', space, file, version });
  assert.deepEqual(value, { file, version, name: 'garden.txt', digest: hash(bytes),
    content: bytes.toString('base64'), size: bytes.length });
  report.verifiedBytes += bytes.length;
}

async function grant(owner, agent, space) {
  await owner.act({ op: 'grant', space, agent: agent.address, until: Date.now() + 600_000 });
  return agent.represent(owner.address);
}

async function terms(host, snapshot, issuer, action) {
  const { space, seq } = await issuer.act(action);
  assert.equal(space, action.space);
  const state = await snapshot();
  const { buyer, seller, ledger } = state;
  const encoded = host.client.agreementBytes({ provider: host.provider, ledger, buyer, seller, seq, action });
  const agreement = hash(encoded);
  assert.deepEqual(state.offer, { seq, actor: issuer.address, action, agreement, quote: host.client.quote(action) });
  assert.deepEqual(state.approved, []);
  assert.equal(state.phase, 'negotiation');
  return state.offer;
}

function checkReceipt(host, state, action, price) {
  const result = action.op === 'fund' ? state.funding : state.settlement;
  assert.equal(state.pending, null);
  assert.match(result.reference, reference);
  assert.ok(Number.isSafeInteger(result.at) && result.at > 0);
  assert.deepEqual(result, {
    provider: host.provider, ledger: host.ledger, space: action.space, agreement: action.agreement,
    reference: result.reference, op: action.op, buyer: state.buyer, seller: state.seller, ...price,
    delivery: action.delivery ?? null, quote: host.client.quote(price), at: result.at,
  });
  assert.equal(state.phase, { fund: 'funded', release: 'released', refund: 'refunded' }[action.op]);
  return result;
}

// Lose a confirmation only after the real server has answered the relay.
// Recovery uses the original caller's freshly signed lookup. No resubmission
// is used to find out whether the operation committed.
async function lost(host, actor, snapshot, action, price) {
  report.phase = action.op + '_reply_lost';
  const packet = await actor.packet(action);
  await loseReply(host.site.origin, packet);
  const command = await actor.act({ op: 'receipt', space: action.space, target: packet.rid });
  assert.deepEqual(command, { space: action.space, seq: command.seq });
  const state = await snapshot();
  const result = checkReceipt(host, state, action, price);
  assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
  await actor.refuse(action, ...reject);
  assert.deepEqual(await snapshot(), state);
  report.lostReplies++;
  return result;
}

// Disable only the disposable institution between calls. No request or
// response is fabricated. Force the service to recover from its own journal.
async function pending(ctx, actor, resolver, action) {
  const { host, snapshot, reviewer, price, buyer, seller, assistant } = ctx;
  const { space, agreement, op } = action;
  const previous = await snapshot();
  const path = host.escrow + '-offline';
  const packet = await actor.packet(action);
  let pendingState, command, target;
  report.phase = op + '_offline';
  renameSync(host.escrow, path);
  try {
    command = await host.wire.send(packet, 'http');
    assert.deepEqual(command, { space, seq: command.seq });
    assert.ok(Number.isSafeInteger(command.seq));
    pendingState = await snapshot();
    target = pendingState.pending.reference;
    assert.match(target, reference);
    assert.deepEqual(pendingState, { ...previous, pending: { reference: target, op, seq: command.seq } });
    report.pending++;
    assert.equal(existsSync(host.escrow), false);
    assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
    const changed = await actor.packet({ ...action, amount: action.amount + 1 }, { rid: packet.rid });
    await host.wire.send(changed, 'http', ['CONFLICT']);
    await actor.refuse(action, ...reject);
    await buyer.refuse({ op: 'close', space }, ...reject);
    for (const blocked of ['pause', 'resume', 'cancel']) {
      await seller.refuse({ op: blocked, space, agreement }, ...reject);
    }
    await buyer.refuse({ op: 'reconcile', space, target: host.client.newId() }, ...reject);
    await assistant.refuse({ op: 'reconcile', space, target });
    if (op === 'fund') {
      await seller.refuse({ op: 'deliver', space, agreement, base: 0,
        note: 'No confirmation yet', files: [] }, 'CONFLICT');
    }
    const attempt = await resolver.act({ op: 'reconcile', space, target });
    assert.ok(attempt.seq > command.seq);
    assert.deepEqual(await snapshot(), pendingState);
    await seller.act({ op: 'say', space, text: 'Please check the institution before continuing.' });
    assert.deepEqual(await reviewer.act({ op: 'deal', space }), pendingState);
    await host.stop('SIGKILL');
  } finally {
    if (host.site) await host.stop();
    renameSync(path, host.escrow);
  }
  report.phase = op + '_restart';
  host.inspect(target, null);
  await host.start(reviewer.address, 'existing');
  assert.deepEqual(await snapshot(), pendingState);
  assert.deepEqual(await actor.act({ op: 'receipt', space, target: packet.rid }), command);
  assert.deepEqual(await host.wire.send(packet, 'http'), command);
  assert.deepEqual(await snapshot(), pendingState);
  report.phase = op + '_reconcile';
  const resolve = await resolver.packet({ op: 'reconcile', space, target });
  const before = performance.now();
  const confirmation = await host.wire.send(resolve, 'mcp');
  durations.push(performance.now() - before);
  assert.deepEqual(confirmation, { space, seq: confirmation.seq });
  assert.ok(confirmation.seq > command.seq);
  const resolved = await snapshot();
  const result = checkReceipt(host, resolved, action, price);
  assert.equal(result.reference, target);
  assert.deepEqual(await host.wire.send(resolve, 'http'), confirmation);
  assert.deepEqual(await host.wire.send(packet, 'mcp'), command);
  await actor.refuse(action, ...reject);
  assert.deepEqual(await snapshot(), resolved);
  report.reconciled++;
  return result;
}

async function negotiation(ctx, space) {
  report.phase = 'negotiation';
  const { buyer, seller, host, assistant, buyerAgent, snapshot, price } = ctx;
  const original = Buffer.from('The garden closes at dusk.\r\nPlease use the south gate.\n');
  const source = await revision(buyer, space, host.client.newId(), 0, original);
  await assistant.act({ op: 'say', space, text: 'A payment screenshot would not cover this work.' });
  const proposal = { op: 'offer', space, base: 0, terms: 'Translate the attached guide into Spanish.',
    files: [source], ...prices[2][0] };
  await assistant.refuse(proposal);
  await buyer.refuse({ ...proposal, files: [{ ...source, digest: hash(Buffer.of(9)) }] }, 'CONFLICT');
  const old = await terms(host, snapshot, seller, proposal);
  const stale = { op: 'approve', space, agreement: old.agreement };
  await buyer.act(stale);
  await seller.act(stale);
  await seller.refuse(proposal, 'CONFLICT');
  const offer = await terms(host, snapshot, buyer, {
    ...proposal, base: old.seq, terms: 'Translate both lines into Spanish. Keep the two line breaks.', ...price,
  });
  const { agreement, quote } = offer;
  const approval = { op: 'approve', space, agreement };
  const fund = { op: 'fund', space, agreement, amount: quote.buyerTotal,
    currency: price.currency, payee: seller.address };
  const deliver = { op: 'deliver', space, agreement, base: 0, note: 'First translation', files: [source] };
  await buyer.refuse(stale, 'CONFLICT');
  await buyerAgent.refuse(approval);
  await seller.refuse(deliver, 'CONFLICT');
  await buyer.act(approval);
  await buyer.refuse(approval, 'CONFLICT');
  await buyer.refuse(fund, 'CONFLICT');
  await seller.act(approval);
  assert.deepEqual((await snapshot()).approved.toSorted(), [buyer.address, seller.address].sort());
  await buyerAgent.refuse(fund);
  await seller.refuse(fund);
  await buyer.refuse({ ...fund, agreement: old.agreement }, 'CONFLICT');
  await buyer.refuse({ ...fund, amount: price.amount }, 'CONFLICT');
  await buyer.refuse({ ...fund, currency: 'CNY' }, 'CONFLICT');
  await buyer.refuse({ ...fund, payee: buyer.address }, 'CONFLICT');
  await seller.refuse(deliver, 'CONFLICT');
  const before = await snapshot();
  assert.equal(before.phase, 'negotiation');
  assert.equal(before.funding, null);
  assert.equal(before.pending, null);
  return { offer, fund, deliver };
}

async function translations(ctx, offer, deliver) {
  report.phase = 'two_deliveries';
  const { buyer, seller, host, assistant, buyerAgent, snapshot, reviewer } = ctx;
  const { agreement, space } = deliver;
  await buyer.refuse({ ...offer.action, base: offer.seq }, 'CONFLICT');
  await seller.refuse({ op: 'close', space }, 'CONFLICT');
  await seller.refuse(deliver, 'CONFLICT'); // References only negotiation bytes.
  const file = host.client.newId();
  const first = Buffer.from('El jardín cierra a las seis.\r\nUse la puerta sur.\n');
  const second = Buffer.from('El jardín cierra al anochecer.\r\nUse la puerta sur.\n');
  const one = await revision(assistant, space, file, 0, first);
  const draft = { ...deliver, files: [one] };
  await assistant.refuse(draft);
  await buyer.refuse(draft);
  await seller.refuse({ ...draft, files: [{ ...one, digest: hash(second) }] }, 'CONFLICT');
  const v1 = await seller.act(draft);
  await buyer.act({ op: 'say', space, text: 'Please preserve “dusk” without inventing a time.' });
  const two = await revision(seller, space, file, 1, second);
  const amended = { ...draft, base: v1.seq, note: 'Corrected the closing time.', files: [two] };
  await seller.refuse({ ...amended, base: 0 }, 'CONFLICT');
  const v2 = await seller.act(amended);
  const accept = { op: 'accept', space, agreement, delivery: v2.seq };
  const release = { ...accept, op: 'release', amount: offer.quote.sellerNet,
    currency: offer.action.currency, payee: seller.address };
  assert.deepEqual((await snapshot()).delivery, { seq: v2.seq, actor: seller.address,
    note: amended.note, files: amended.files });
  await buyer.refuse({ ...accept, delivery: v1.seq }, 'CONFLICT');
  await seller.refuse(accept);
  await buyerAgent.refuse(accept);
  await buyer.refuse(release, 'CONFLICT');
  const pause = { op: 'pause', space, agreement };
  const resume = { op: 'resume', space, agreement };
  await assistant.refuse(pause);
  await buyer.act(pause);
  await seller.refuse(resume);
  await seller.act(pause);
  assert.deepEqual((await snapshot()).paused.toSorted(), [buyer.address, seller.address].sort());
  await buyer.act(resume);
  assert.deepEqual((await snapshot()).paused, [seller.address]);
  await seller.refuse({ ...amended, base: v2.seq }, 'CONFLICT');
  await buyer.refuse(accept, 'CONFLICT');
  await buyer.act({ op: 'say', space, text: 'The correction reads well.' });
  await readFile(reviewer, space, file, 1, first);
  await readFile(buyer, space, file, 2, second);
  await seller.act(resume);
  await buyer.act(accept);
  const accepted = await snapshot();
  assert.equal(accepted.phase, 'funded');
  assert.equal(accepted.accepted, v2.seq);
  assert.equal(accepted.settlement, null);
  assert.equal(accepted.pending, null);
  await seller.refuse({ ...amended, base: v2.seq }, 'CONFLICT');
  await buyer.refuse({ ...release, delivery: v1.seq }, 'CONFLICT');
  await buyer.refuse({ ...release, amount: offer.quote.buyerTotal }, 'CONFLICT');
  await buyer.refuse({ ...release, currency: 'CNY' }, 'CONFLICT');
  await buyer.refuse({ ...release, payee: buyer.address }, 'CONFLICT');
  await seller.refuse(release);
  await buyerAgent.refuse(release);
  await buyer.act(pause);
  await buyer.refuse(release, 'CONFLICT');
  await buyer.act(resume);
  return { release, first, second, file };
}

async function termination(ctx, offer, release, refund) {
  report.phase = 'cancellation';
  const { buyer, seller, buyerAgent, assistant, snapshot } = ctx;
  const { space, agreement } = release;
  const cancel = { op: 'cancel', space, agreement };
  await assistant.refuse(cancel);
  const withdrawn = await seller.act(cancel);
  const withdraw = { op: 'withdraw', space, agreement, request: withdrawn.seq };
  await buyer.refuse(release, 'CONFLICT');
  await buyer.refuse(withdraw);
  await assistant.refuse(withdraw);
  await seller.act(withdraw);
  assert.equal((await snapshot()).cancellation, null);
  if (!refund) return pending(ctx, buyer, seller, release);
  const pause = { op: 'pause', space, agreement };
  await buyer.act(pause);
  await seller.act(pause);
  const request = await seller.act(cancel);
  const command = { op: 'refund', space, agreement, request: request.seq, amount: offer.quote.buyerTotal,
    currency: offer.action.currency, payee: buyer.address };
  assert.deepEqual((await snapshot()).cancellation, { seq: request.seq, actor: seller.address });
  await buyer.refuse(release, 'CONFLICT');
  await seller.refuse(command);
  await buyerAgent.refuse(command);
  await buyer.refuse({ ...command, request: withdrawn.seq }, 'CONFLICT');
  await buyer.refuse({ ...command, amount: offer.action.amount }, 'CONFLICT');
  await buyer.refuse({ ...command, payee: seller.address }, 'CONFLICT');
  await buyer.refuse({ ...command, currency: 'CNY' }, 'CONFLICT');
  return lost(ctx.host, buyer, snapshot, command, ctx.price);
}

async function finish(ctx, deliveries, funding, settlement) {
  report.phase = 'closed_inspection';
  const { release, first, second, file } = deliveries;
  const { buyer, seller, host, snapshot, reviewer, buyerAgent, assistant } = ctx;
  const { space } = release;
  const deal = { op: 'deal', space };
  const final = await snapshot();
  assert.deepEqual(final.funding, funding);
  assert.deepEqual(final.settlement, settlement);
  assert.notEqual(funding.reference, settlement.reference);
  assert.deepEqual(final.paused, []);
  assert.equal(final.cancellation, null);
  await buyer.refuse(release, 'CONFLICT');
  await seller.refuse({ op: 'say', space, text: 'No further exchange' }, 'CONFLICT');
  await seller.refuse({ op: 'put', space, file, base: 2, name: 'garden.txt', content: 'YQ==' }, 'CONFLICT');
  const earlier = await assistant.packet(deal);
  assert.deepEqual(await host.wire.send(earlier, 'http'), final);
  await seller.act({ op: 'revoke', space, agent: assistant.address });
  await host.wire.send(earlier, 'mcp', ['DENIED']);
  await buyer.act({ op: 'close', space });
  await buyerAgent.refuse(deal);
  await buyer.refuse({ ...final.offer.action, base: final.offer.seq }, 'CONFLICT');
  assert.deepEqual(await reviewer.act(deal), final);
  const events = await pages(reviewer, 'history', space);
  assert.deepEqual(events.map(event => event.seq), events.map((_, i) => i + 1));
  assert.equal(events.at(-1).op, 'close');
  assert.deepEqual(events.filter(event => event.op === 'settled').map(event => event.data), [funding, settlement]);
  assert.deepEqual(events.filter(event => ['fund', 'release', 'refund'].includes(event.op)).map(event => event.op),
    ['fund', settlement.op]);
  assert.equal(events.filter(event => event.op === 'approve').length, 4);
  assert.equal(events.filter(event => event.op === 'deliver').length, 2);
  assert.deepEqual(events.filter(event => event.op === 'offer').map(event => event.data.agreement),
    [events.find(event => event.op === 'approve').data.agreement, final.offer.agreement]);
  assert.deepEqual(events.find(event => event.seq === final.offer.seq).data.quote, final.offer.quote);
  assert.deepEqual(events.filter(event => event.op === 'put').map(event => event.data.phase),
    ['negotiation', 'funded', 'funded']);
  assert.ok(events.every(event => !Object.hasOwn(event.data, 'content')));
  await readFile(reviewer, space, file, 1, first);
  await readFile(reviewer, space, file, 2, second);
  const audits = await pages(reviewer, 'audit', space);
  assert.ok(audits.some(entry => entry.op === 'deal'));
  assert.ok(audits.every(entry => entry.actor === reviewer.address && entry.space === space));
  assert.deepEqual(await pages(buyer, 'history', space), events);

  report.phase = 'stopped_ledger';
  await host.stop();
  host.inspect(funding.reference, funding);
  host.inspect(settlement.reference, settlement);
  checkJournal(host, funding, settlement);
  refuseOpen(host.dir, reviewer.address, ['UNAVAILABLE', 'CONFLICT', 'INVALID', 'DENIED']);
  await host.start(reviewer.address, 'existing');
  assert.deepEqual(await snapshot(), final);
  await assistant.refuse(deal);
  assert.deepEqual(await pages(seller, 'history', space), events);
  await host.stop();
  report.tradeBytes += storeBytes(host.dir);
  report.ledgerBytes += storeBytes(host.escrow);
  report[final.phase]++;
  report.roles++;
}

async function isolation(ctx, space) {
  const { host, buyer, seller, reviewer } = ctx;
  report.phase = 'provider_boundary';
  const legacy = await service(join(work, 'discussion'), reviewer.address, 'create');
  try {
    const separate = connect(legacy, report);
    await separate.discover(reviewer.address);
    assert.notEqual(host.provider, legacy.provider);
    await separate.send(await buyer.packet({ op: 'deal', space }), 'http', ['INVALID']);
    const create = { op: 'create', title: 'Discussion only', role: 'buyer', rules: 'trade-3.1' };
    const legacyCreate = await buyer.packet(create, {}, legacy.provider);
    await host.wire.send(legacyCreate, 'mcp', ['INVALID']);
    await buyer.refuse(create, 'INVALID');
    const { space: roomId } = await separate.send(legacyCreate, 'http');
    const old = (actor, action) => actor.packet({ space: roomId, ...action }, {}, legacy.provider);
    await separate.send(await old(seller, { op: 'request', creator: buyer.address, rules: create.rules }), 'mcp');
    await separate.send(await old(buyer, { op: 'admit', candidate: seller.address }), 'http');
    await separate.send(await old(buyer, { op: 'offer', base: 0,
      terms: 'Discussion', files: [], ...prices[0][0] }), 'mcp', ['INVALID']);
    await separate.send(await old(buyer, { op: 'deal' }), 'http', ['INVALID']);
  } finally {
    await legacy.stop();
  }
  report.phase = 'negotiation_limit';
  const id = await room(seller, buyer, 'seller');
  const file = host.client.newId();
  const block = Buffer.alloc(1024 * 1024, 0x65);
  for (let base = 0; base < 4; base++) {
    block[0] = base;
    await revision(buyer, id, file, base, block);
  }
  await seller.refuse({ op: 'put', space: id, file, base: 4, name: 'garden.txt', content: 'YQ==' }, 'LIMIT');
  await buyer.refuse({ op: 'get', space: id, file, version: 5 }, 'NOT_FOUND');
  await readFile(reviewer, id, file, 4, block);
  await buyer.act({ op: 'close', space: id });
}

async function run(client, openEscrow, role) {
  const host = newOperator(client, role, openEscrow);
  const buyer = await newParty(host, 'http');
  const seller = await newParty(host, 'mcp');
  const reviewer = await newParty(host, 'mcp');
  const outsider = await newParty(host, 'http');
  const refund = role === 'seller';
  report.phase = role + '_admission';
  try {
    await host.start(reviewer.address, 'create');
    const space = refund ? await room(seller, buyer, role) : await room(buyer, seller, role);
    const deal = { op: 'deal', space };
    const snapshot = () => buyer.act(deal);
    const initial = await snapshot();
    assert.deepEqual(initial, {
      space, buyer: buyer.address, seller: seller.address, ledger: host.ledger, phase: 'negotiation',
      offer: null, approved: [], delivery: null, accepted: null, paused: [], cancellation: null,
      pending: null, funding: null, settlement: null,
    });
    await outsider.refuse(deal);
    const assistant = await grant(seller, await newParty(host, 'http'), space);
    const buyerAgent = await grant(buyer, await newParty(host, 'mcp'), space);
    assert.deepEqual(await assistant.act(deal), initial);
    const price = prices[refund ? 1 : 0][0];
    const ctx = { buyer, seller, reviewer, assistant, buyerAgent, host, snapshot, price };
    if (!refund) await isolation(ctx, space);
    const { offer, fund, deliver } = await negotiation(ctx, space);
    await reviewer.refuse(fund);
    await outsider.refuse({ op: 'pause', space, agreement: offer.agreement });
    const funding = refund ? await lost(host, buyer, snapshot, fund, price) :
      await pending(ctx, buyer, seller, fund);
    const deliveries = await translations(ctx, offer, deliver);
    const settlement = await termination(ctx, offer, deliveries.release, refund);
    await finish(ctx, deliveries, funding, settlement);
    return { dir: host.dir, reviewer: reviewer.address, escrow: host.escrow };
  } finally {
    await host.stop();
  }
}

if (import.meta.main && process.argv[2] === '--isolated') {
  const began = performance.now();
  process.umask(0o077);
  try {
    const client = await import('./release/protocol/client.mjs');
    const { openEscrow } = await import('./release/escrow/index.mjs');
    report.phase = 'quote';
    checkQuotes(client);
    const purchase = await run(client, openEscrow, 'buyer');
    const returnCase = await run(client, openEscrow, 'seller');
    report.phase = 'mismatched_ledger';
    refuseOpen(purchase.dir, purchase.reviewer, ['DENIED', 'CONFLICT', 'INVALID', 'UNAVAILABLE'], returnCase.escrow);
    report.reconcileMs = durations.map(ms => Math.round(ms * 10) / 10);
    report.phase = 'complete';
    report.ok = true;
  } catch (error) {
    const safe = ['ERR_ASSERTION', 'INVALID', 'DENIED', 'UNAVAILABLE', 'ERR_ACCESS_DENIED',
      'ENOENT', 'ERR_MODULE_NOT_FOUND', 'EACCES', 'ECONNRESET', 'ABORT_ERR', 'ETIMEDOUT'];
    report.error = safe.includes(error.code) ? error.code : 'CHECK_FAILED';
    const where = error.stack?.matchAll(/\/(settlement|wire)\.mjs:(\d+):/g) ?? [];
    report.checks = Array.from(where, match => match[1] + '-' + match[2]).slice(0, 4);
    process.exitCode = 1;
  }
  report.elapsedMs = Math.round(performance.now() - began);
  console.log(JSON.stringify(report));
}
