import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { start } from '../../gateway/index.mjs';
import { agreementBytes, digest, generateIdentity, newId, quote } from '../../protocol/client.mjs';
import { verify } from '../../protocol/verify.mjs';
import { checkedDeal } from '../deal.mjs';
import { commands, local } from './host.mjs';

const fresh = () => mkdtempDisposableSync(join(tmpdir(), 'trade-deal-'));
const rules = 'trade-3.2';
const pricing = {
  amount: 100000, currency: 'USD', plan: 'standard', escrowBps: 5000, platformBps: 5000,
  payment: 'bank', payout: 'bank',
};
const odd = {
  amount: 10025, currency: 'EUR', plan: 'standard', escrowBps: 2500, platformBps: 3325,
  payment: 'card', payout: 'fast',
};

test('offline quote needs no key or provider and rejects fractional or uncovered amounts', async () => {
  using temp = fresh();
  const { cli } = commands(temp.path);
  const standard = await cli(['quote'], pricing);
  assert.deepEqual(standard.result, {
    escrowFee: 2000, platformFee: 200, paymentFee: 0, payoutFee: 0,
    buyerEscrow: 1000, buyerPlatform: 100, buyerTotal: 101100, sellerNet: 98900,
  });
  assert.deepEqual((await cli(['quote'], odd)).result, {
    escrowFee: 201, platformFee: 200, paymentFee: 100, payoutFee: 50,
    buyerEscrow: 50, buyerPlatform: 67, buyerTotal: 10242, sellerNet: 9691,
  });
  for (const amount of [0, 1, 0.5, 1_000_000_001]) await cli(['quote'], { ...pricing, amount }, 'INVALID');
  await cli(['quote'], { ...pricing, currency: 'GBP' }, 'INVALID');
  await cli(['quote'], { ...pricing, escrowBps: 10001 }, 'INVALID');
  await cli(['quote', '--key', 'unused'], pricing, 'INVALID');
});

async function snapshot(buyer) {
  const seller = (await generateIdentity()).address;
  const reviewer = (await generateIdentity()).address;
  const provider = newId();
  const ledger = newId();
  const space = newId();
  const site = { v: 1, provider, rules, reviewer, policy: 'Simulation only.', ledger, simulation: true };
  const action = { op: 'offer', space, ...pricing, base: 0, terms: 'One revision', files: [] };
  const seq = 4;
  const agreement = await digest(agreementBytes({ provider, ledger, buyer, seller, seq, action }));
  const offer = { seq, actor: buyer, action, agreement, quote: quote(action) };
  const deal = {
    space, buyer, seller, ledger, offer, approved: [buyer, seller], phase: 'negotiation', delivery: null,
    accepted: null, paused: [], cancellation: null, pending: null, funding: null, settlement: null,
  };
  return { site, deal };
}

test('snapshots bind both parties, the exact offer, the ledger, every fee and the accepted delivery', async () => {
  const buyer = (await generateIdentity()).address;
  const { site, deal } = await snapshot(buyer);
  const { ledger, seller, space, offer } = deal;
  const funding = {
    provider: site.provider, ledger, space, agreement: offer.agreement, reference: newId(), op: 'fund',
    buyer, seller, ...pricing, delivery: null, quote: quote(pricing), at: Date.now(),
  };
  const settled = {
    ...deal, phase: 'released', funding, delivery: { seq: 9, actor: seller, note: 'Final', files: [] },
    accepted: 9, settlement: { ...funding, reference: newId(), op: 'release', delivery: 9 },
  };
  assert.equal(await checkedDeal(settled, site, space, buyer), settled);
  for (const change of [
    d => { d.ledger = newId(); },
    d => { d.seller = buyer; },
    d => { d.offer.action.terms += ' changed'; },
    d => { d.offer.quote.buyerTotal++; },
    d => { d.approved = [buyer, buyer]; },
    d => { d.paused = [buyer]; },
    d => { d.funding = null; },
    d => { d.funding.provider = newId(); },
    d => { d.funding.quote.platformFee++; },
    d => { d.funding.amount = d.offer.quote.buyerTotal; },
    d => { d.settlement.delivery++; },
    d => { d.settlement.reference = d.funding.reference; },
    d => { d.accepted = null; },
    d => { d.delivery.files = [{ file: newId(), version: 1, digest: 'bad' }]; },
    d => { d.settlement.extra = 1; },
    d => { d.pending = { op: 'refund', seq: 10, reference: newId() }; },
  ]) {
    const changed = structuredClone(settled);
    change(changed);
    await assert.rejects(checkedDeal(changed, site, space, buyer), { code: 'UNAVAILABLE' });
  }
});

test('tampered fees block authorization and a command acknowledgement alone never proves coverage', async () => {
  using temp = fresh();
  const { key, client } = commands(temp.path);
  const buyer = await key('buyer');
  const { site, deal } = await snapshot(buyer);
  const { space, offer, seller } = deal;
  const action = {
    op: 'fund', space, agreement: offer.agreement, currency: 'USD', amount: 101100, payee: seller,
  };
  let badQuote = true;
  const requests = [];
  const relay = await local(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/provider') return res.end(JSON.stringify(site));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const packet = verify(JSON.parse(Buffer.concat(chunks)), site.provider);
    requests.push(packet);
    const result = packet.action.op === 'deal' ? structuredClone(deal) : { space, seq: 7 };
    if (result.offer && badQuote) result.offer.quote.sellerNet++;
    res.end(JSON.stringify({ ok: true, result }));
  });
  try {
    const submit = client({ ...site, origin: relay.origin }, 'buyer');
    const rejected = await submit(['action'], action, 'UNAVAILABLE');
    assert.ok(!rejected.uncertain && !rejected.recorded);
    assert.deepEqual(requests.map(p => p.action.op), ['deal']);
    badQuote = false;
    const response = await submit(['action'], action, 'UNAVAILABLE');
    assert.ok(response.recorded && response.result.seq === 7 && response.rid === requests[2].rid);
    assert.ok(!response.deal && !response.uncertain);
    assert.deepEqual(requests.map(p => p.action.op), ['deal', 'deal', 'fund', 'deal']);
    assert.equal(new Set(requests.map(p => p.rid)).size, requests.length);
  } finally {
    await relay.close();
  }
});

async function scenario(path, finish, t) {
  const { key, client, cli, dir } = commands(path);
  const buyer = await key('buyer');
  const seller = await key('seller');
  const reviewer = await key('reviewer');
  const agent = await key('agent');
  const config = { dir: join(dir, 'orders'), escrowDir: join(dir, 'ledger'), reviewer, port: 0 };
  mkdirSync(config.dir, { mode: 0o700 });
  mkdirSync(config.escrowDir, { mode: 0o700 });
  const site = await start({ ...config, mode: 'create' });
  const refund = finish === 'refund';
  const price = refund ? { ...odd, currency: 'CNY', plan: 'flat' } : odd;
  const payment = quote(price);
  const buy = client(site, 'buyer', refund ? 'http' : 'mcp');
  const sell = client(site, 'seller', refund ? 'mcp' : 'http');
  const delegated = client(site, 'agent', 'mcp', buyer);
  const inspect = client(site, 'reviewer');
  const creator = refund ? buy : sell;
  const applicant = refund ? sell : buy;
  const send = (call, action, error) => call(['action'], action, error);
  try {
    const info = (await cli(['describe', '--origin', site.origin, '--transport', 'mcp'])).result;
    assert.ok(info.rules === rules && info.simulation && info.ledger !== info.provider);
    const create = { op: 'create', title: 'Translate the brochure', role: refund ? 'buyer' : 'seller', rules };
    await send(creator, { ...create, rules: 'trade-3.1' }, 'INVALID');
    const { space } = (await send(creator, create)).result;
    const preview = (await send(applicant, { op: 'preview', space })).result;
    assert.equal(preview.rules, rules);
    await send(applicant, { op: 'request', space, rules, creator: preview.creator });
    await send(creator, { op: 'admit', space, candidate: refund ? seller : buyer });
    const read = { op: 'deal', space };
    const initial = (await send(creator, read)).result;
    assert.ok(initial.ledger === info.ledger && initial.buyer === buyer && initial.seller === seller);
    assert.ok(initial.offer === null && initial.phase === 'negotiation');
    await send(buy, { op: 'grant', space, agent, until: Date.now() + 300_000 });
    const offer = { op: 'offer', space, base: 0, terms: 'Two paragraphs', files: [], ...price };
    await send(delegated, offer, 'DENIED');
    await send(inspect, offer, 'DENIED');
    const first = await send(creator, offer);
    const previous = first.deal.offer;
    const old = { op: 'approve', space, agreement: previous.agreement };
    await send(buy, old);
    const replacement = await send(applicant, { ...offer, base: previous.seq, terms: 'Include the caption' });
    assert.equal(replacement.deal.approved.length, 0);
    const { agreement } = replacement.deal.offer;
    assert.notEqual(agreement, previous.agreement);
    assert.deepEqual(replacement.deal.offer.quote, payment);
    await send(buy, old, 'CONFLICT');
    await send(sell, offer, 'CONFLICT');
    const approve = { op: 'approve', space, agreement };
    const fund = { op: 'fund', space, agreement, amount: payment.buyerTotal, currency: price.currency, payee: seller };
    await send(buy, approve);
    await send(buy, fund, 'CONFLICT');
    await send(sell, approve);
    await send(buy, { ...fund, amount: price.amount }, 'CONFLICT');
    await send(buy, { ...fund, payee: buyer }, 'CONFLICT');
    await send(buy, { ...fund, currency: 'USD' }, 'CONFLICT');
    await send(sell, fund, 'DENIED');
    await send(delegated, fund, 'DENIED');

    writeFileSync(join(dir, 'draft.txt'), 'Draft for negotiation');
    const { file, version, digest: draftDigest } = (await sell(['upload', '--space', space, '--input', 'draft.txt'])).result;
    const original = { file, version, digest: draftDigest };
    const deliver = { op: 'deliver', space, agreement, base: 0, note: '', files: [original] };
    await send(sell, deliver, 'CONFLICT');
    const fundStart = performance.now();
    const authorized = await send(buy, fund);
    const fundMs = Math.round(performance.now() - fundStart);
    assert.equal(authorized.deal.phase, 'funded');
    assert.equal(authorized.deal.funding.op, 'fund');
    assert.equal(authorized.deal.funding.amount, price.amount);
    assert.deepEqual(authorized.deal.funding.quote, payment);
    assert.equal(authorized.deal.pending, null);
    assert.equal((await send(delegated, read)).result.phase, 'funded');
    await send(sell, deliver, 'CONFLICT');
    await send(buy, { op: 'close', space }, 'CONFLICT');
    let finalAction;
    if (refund) {
      const pause = { op: 'pause', space, agreement };
      await send(buy, pause);
      await send(sell, pause);
      assert.equal((await send(buy, { ...pause, op: 'resume' })).deal.paused.length, 1);
      const cancel = { op: 'cancel', space, agreement };
      const withdrawn = await send(buy, cancel);
      await send(buy, { op: 'withdraw', space, agreement, request: withdrawn.result.seq });
      const requested = await send(sell, cancel);
      const request = requested.deal.cancellation.seq;
      finalAction = { op: 'refund', space, agreement, request, amount: payment.buyerTotal,
        currency: price.currency, payee: buyer };
      await send(sell, finalAction, 'DENIED');
      await send(buy, { ...finalAction, request: withdrawn.result.seq }, 'CONFLICT');
      await send(buy, { ...finalAction, payee: seller }, 'CONFLICT');
    } else {
      const revisions = ['First paragraph.\nSecond paragraph.', 'First paragraph.\nSecond paragraph.\nCaption.'];
      let base = 0;
      let firstDelivery;
      for (const [i, text] of revisions.entries()) {
        writeFileSync(join(dir, 'translation.txt'), text);
        const uploaded = await sell(['upload', '--space', space, '--file', file, '--base', String(i + 1),
          '--input', 'translation.txt']);
        const ref = { file, version: i + 2, digest: await digest(Buffer.from(text)) };
        assert.equal(uploaded.result.digest, ref.digest);
        const delivered = await send(sell, { ...deliver, base, files: [ref] });
        base = delivered.result.seq;
        firstDelivery ??= base;
      }
      const accept = { op: 'accept', space, agreement, delivery: base };
      finalAction = { ...accept, op: 'release', amount: payment.sellerNet, currency: price.currency, payee: seller };
      await send(buy, { ...accept, delivery: firstDelivery }, 'CONFLICT');
      await send(buy, finalAction, 'CONFLICT');
      const accepted = await send(buy, accept);
      assert.ok(accepted.deal.accepted === base && accepted.deal.settlement === null);
      await send(buy, { ...finalAction, amount: payment.buyerTotal }, 'CONFLICT');
    }
    const finalStart = performance.now();
    const final = await send(buy, finalAction);
    const finalMs = Math.round(performance.now() - finalStart);
    const snapshotBytes = Buffer.byteLength(JSON.stringify(final.deal));
    t.diagnostic(JSON.stringify({ fundMs, finalMs, snapshotBytes }));
    const phase = refund ? 'refunded' : 'released';
    assert.equal(final.deal.phase, phase);
    assert.equal(final.deal.settlement.op, finish);
    assert.deepEqual(final.deal.settlement.quote, payment);
    const alternate = client(site, 'buyer', refund ? 'mcp' : 'http');
    const duplicate = await alternate(['action', '--rid', final.rid], finalAction);
    assert.ok(duplicate.result.seq === final.result.seq && duplicate.deal.settlement.reference === final.deal.settlement.reference);
    assert.deepEqual((await alternate(['receipt', '--target', final.rid, '--space', space])).result, final.result);
    await send(sell, { op: 'close', space });
    assert.equal((await send(inspect, read)).result.phase, phase);
    const history = (await send(inspect, { op: 'history', after: 0, space })).result;
    assert.deepEqual(history.events.filter(e => e.op === 'settled').map(e => e.data.op), ['fund', finish]);
  } finally {
    await site.close();
  }
}

for (const finish of ['release', 'refund']) {
  test('owners complete a simulated ' + finish + ' across HTTP and MCP with current permissions', async t => {
    using temp = fresh();
    await scenario(temp.path, finish, t);
  });
}

test('an offline ledger leaves one pending instruction across restart until an owner reconciles it', async () => {
  using temp = fresh();
  const { key, client, dir } = commands(temp.path);
  const reviewer = await key('reviewer');
  const buyer = await key('buyer');
  const seller = await key('seller');
  const escrowDir = join(dir, 'ledger');
  const offline = join(dir, 'offline');
  const config = { dir: join(dir, 'orders'), escrowDir, reviewer, port: 0 };
  mkdirSync(config.dir, { mode: 0o700 });
  mkdirSync(escrowDir, { mode: 0o700 });
  const site = await start({ ...config, mode: 'create' });
  const buy = client(site, 'buyer');
  const sell = client(site, 'seller', 'mcp');
  let space, fund, recorded, pending;
  try {
    const create = await buy(['action'], { op: 'create', role: 'buyer', title: 'Review', rules });
    space = create.result.space;
    await sell(['action'], { op: 'request', space, creator: buyer, rules });
    await buy(['action'], { op: 'admit', space, candidate: seller });
    const proposed = await sell(['action'], { op: 'offer', space, base: 0, terms: 'Review', files: [], ...pricing });
    const { agreement } = proposed.deal.offer;
    const approve = { op: 'approve', space, agreement };
    await buy(['action'], approve);
    await sell(['action'], approve);
    fund = { op: 'fund', space, agreement, amount: 101100, currency: 'USD', payee: seller };
    // The real ledger subprocess has exited. Make its own directory temporarily unavailable.
    renameSync(escrowDir, offline);
    try {
      recorded = await buy(['action'], fund);
      pending = recorded.deal.pending;
      assert.ok(pending?.op === 'fund' && pending.seq === recorded.result.seq);
      assert.ok(recorded.deal.phase === 'negotiation' && recorded.deal.funding === null);
      await buy(['action'], { op: 'close', space }, 'CONFLICT');
      await sell(['action'], { op: 'deliver', space, agreement, base: 0, note: 'Early', files: [] }, 'CONFLICT');
      const unresolved = await sell(['action'], { op: 'reconcile', space, target: pending.reference });
      assert.ok(unresolved.deal.pending.reference === pending.reference && unresolved.deal.funding === null);
    } finally {
      renameSync(offline, escrowDir);
    }
  } finally {
    await site.close();
  }

  const reopened = await start({ ...config, mode: 'existing' });
  try {
    assert.ok(reopened.provider === site.provider);
    const owner = client(reopened, 'buyer', 'mcp');
    const peer = client(reopened, 'seller');
    const receipt = await owner(['receipt', '--space', space, '--target', recorded.rid]);
    assert.equal(receipt.result.seq, recorded.result.seq);
    const repeated = await owner(['action', '--rid', recorded.rid], fund);
    assert.ok(repeated.deal.pending.reference === pending.reference && !repeated.deal.funding);
    await peer(['action'], { op: 'reconcile', space, target: newId() }, 'CONFLICT');
    const resolved = await peer(['action'], { op: 'reconcile', space, target: pending.reference });
    assert.ok(!resolved.deal.pending && resolved.deal.phase === 'funded');
    assert.ok(resolved.deal.ledger === recorded.deal.ledger && resolved.deal.funding.reference === pending.reference);
    const log = await owner(['action'], { op: 'history', space, after: 0 });
    assert.equal(log.result.events.filter(e => e.op === 'fund').length, 1);
    assert.equal(log.result.events.filter(e => e.op === 'settled').length, 1);
  } finally {
    await reopened.close();
  }
});

test('the discussion provider keeps its original descriptor and cannot authorize a simulated deal', async () => {
  using temp = fresh();
  const { dir, cli, key, client } = commands(temp.path);
  const reviewer = await key('reviewer');
  await key('buyer');
  const site = await start({ dir: join(dir, 'discussion'), reviewer, mode: 'create', port: 0 });
  try {
    for (const transport of ['http', 'mcp']) {
      const { result } = await cli(['describe', '--transport', transport, '--origin', site.origin]);
      assert.deepEqual(Object.keys(result).sort(), ['policy', 'provider', 'reviewer', 'rules', 'v']);
      assert.equal(result.rules, 'trade-3.1');
      const buyer = client(site, 'buyer', transport);
      await buyer(['action'], { op: 'create', title: 'Simulation', role: 'buyer', rules }, 'INVALID');
      await buyer(['action'], { op: 'deal', space: newId() }, 'INVALID');
      await buyer(['action'], { op: 'offer', space: newId(), terms: 'Review', base: 0, files: [], ...pricing }, 'INVALID');
      const list = await buyer(['action'], { op: 'list', after: '' });
      assert.deepEqual(list.result.spaces, []);
    }
  } finally {
    await site.close();
  }
});
