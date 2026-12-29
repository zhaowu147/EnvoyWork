// Helpers for the independent, opt-in dispute and operator checks only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cli, connect, newParty, service } from './wire.mjs';

export const work = join(process.cwd(), 'work');
export const rules = 'trade-3.3';
export const price = { amount: 10000, currency: 'USD', plan: 'standard', escrowBps: 5000,
  platformBps: 5000, payment: 'bank', payout: 'bank' };
export const quote = { escrowFee: 200, platformFee: 200, paymentFee: 0, payoutFee: 0,
  buyerEscrow: 100, buyerPlatform: 100, buyerTotal: 10200, sellerNet: 9800 };
export const sum = bytes => createHash('sha256').update(bytes).digest('hex');
export const report = { ok: false, phase: 'load', http: 0, mcp: 0, responses: 0, responseBytes: 0,
  refusals: 0, ledgerReads: 0, verifiedBytes: 0, storeBytes: 0, ledgerBytes: 0 };
export const elapsed = start => Math.round((performance.now() - start) * 10) / 10;

export async function exercise(run) {
  process.umask(0o077);
  const start = performance.now();
  try {
    const client = await import('./release/protocol/client.mjs');
    const { openEscrow } = await import('./release/escrow/index.mjs');
    await run(client, openEscrow);
    report.phase = 'complete';
    report.ok = true;
  } catch (error) {
    const safe = ['ERR_ASSERTION', 'INVALID', 'DENIED', 'UNAVAILABLE', 'ERR_ACCESS_DENIED',
      'ENOENT', 'ERR_MODULE_NOT_FOUND', 'EACCES', 'ECONNRESET', 'ABORT_ERR', 'ETIMEDOUT'];
    report.error = safe.includes(error.code) ? error.code : 'CHECK_FAILED';
    const trace = error.stack?.matchAll(/\/(case|review|single|independence|wire)\.mjs:(\d+):/g) ?? [];
    report.checks = Array.from(trace, m => m[1] + '-' + m[2]).slice(0, 4);
    process.exitCode = 1;
  }
  report.elapsedMs = elapsed(start);
  console.log(JSON.stringify(report));
}

export async function operator(client, name, identities = {}, explicitRules) {
  // Avoid overlapping path prefixes in separate Node permission entries.
  const dir = join(work, name + '-trade');
  const escrow = join(work, name + '-escrow');
  const host = { client, dir, escrow, explicitRules };
  for (const [role, via] of Object.entries({ buyer: 'http', seller: 'mcp', reviewer: 'mcp',
    arbitrator: 'http', other: 'http', agent: 'mcp' })) {
    host[role] = await newParty(host, via, identities[role]);
  }
  const { reviewer, arbitrator, buyer, seller } = host;
  assert.equal(new Set([reviewer, arbitrator, buyer, seller].map(p => p.address)).size, 4);

  async function start() {
    assert.ok(!host.site);
    const mode = host.provider ? 'existing' : 'create';
    host.site = await service(dir, reviewer.address, mode, escrow, arbitrator.address, explicitRules);
    host.wire = connect(host.site, report);
    const info = await host.wire.discover(reviewer.address, true, arbitrator.address, explicitRules);
    if (mode === 'create') {
      host.provider = info.provider;
      host.ledger = info.ledger;
    } else {
      assert.equal(info.provider, host.provider);
      assert.equal(info.ledger, host.ledger);
    }
  }
  async function stop(signal) {
    const active = host.site;
    host.site = null;
    if (active) await active.stop(signal);
  }
  return Object.assign(host, { start, stop });
}

export async function pages(actor, op, space) {
  let after = 0;
  const rows = [];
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
    assert.equal(page.next, after);
    assert.ok(items.length > 0);
  }
  assert.fail('Unexpected pagination');
}

export async function openRoom(host, role, { competing = true } = {}) {
  const { seller, buyer, arbitrator, reviewer, other } = host;
  const rules = host.explicitRules ?? 'trade-3.3';
  const [creator, peer] = role === 'buyer' ? [buyer, seller] : [seller, buyer];
  const create = { op: 'create', role, title: 'Translation of a gallery notice', rules };
  const { space } = await creator.act(create);
  const request = { op: 'request', creator: creator.address, space, rules };
  const preview = await peer.act({ op: 'preview', space });
  assert.equal(preview.creator, creator.address);
  assert.equal(preview.rules, rules);
  await arbitrator.refuse(create);
  await arbitrator.refuse(request);
  await reviewer.refuse(request);
  if (competing) await other.act(request);
  const application = await peer.act(request);
  await creator.act({ op: 'admit', space, candidate: peer.address });
  const deal = { op: 'deal', space };
  const snapshot = () => buyer.act(deal);
  const current = await snapshot();
  assert.equal(current.phase, 'negotiation');
  assert.equal(current.dispute, null);
  assert.equal(current.ledger, host.ledger);
  assert.equal(current.buyer, buyer.address);
  assert.equal(current.seller, seller.address);
  await other.refuse(deal);
  if (rules === 'trade-3.3') {
    await buyer.refuse({ op: 'recent', space, before: 0 }, 'INVALID');
    await buyer.refuse({ op: 'refer', space, seqs: [application.seq], files: [] }, 'INVALID');
    await arbitrator.refuse({ op: 'decide', space, agreement: '0'.repeat(64), case: 1, answer: 0,
      sellerBps: 0, reason: 'Unavailable on this provider.', evidence: [1] }, 'INVALID');
  }
  await arbitrator.refuse(deal);
  await arbitrator.refuse({ op: 'history', space, after: 0 });
  assert.ok(!(await arbitrator.act({ op: 'list', after: '' })).spaces.some(row => row.space === space));
  assert.ok(!JSON.stringify(await pages(peer, 'history', space)).includes(other.address));
  return { host, space, snapshot, application: application.seq, competing };
}

export async function fund(ctx) {
  const { host, space, snapshot } = ctx;
  const { buyer, seller, arbitrator, client, ledger, provider } = host;
  const action = { op: 'offer', space, base: 0, ...price, files: [],
    terms: 'Translate both paragraphs into Spanish. Include the access instructions.' };
  const { seq } = await seller.act(action);
  const fields = { provider, ledger, buyer: buyer.address, seller: seller.address, seq, action };
  const agreement = sum(client.agreementBytes({ ...fields, arbitrator: arbitrator.address }));
  const old = sum(client.agreementBytes(fields));
  assert.notEqual(old, agreement);
  assert.notEqual(agreement, sum(client.agreementBytes({ ...fields, arbitrator: host.other.address })));
  assert.deepEqual((await snapshot()).offer, { action, agreement, quote, seq, actor: seller.address });
  const base = { space, agreement };
  const challenge = { ...base, op: 'challenge', base: 0, delivery: 0, reason: 'Check coverage.', evidence: [] };
  await buyer.act({ op: 'say', space, text: 'An outside payment was mentioned.' });
  await buyer.refuse(challenge, 'CONFLICT');
  await buyer.refuse({ op: 'approve', space, agreement: old }, 'CONFLICT');
  await buyer.act({ ...base, op: 'approve' });
  await seller.act({ ...base, op: 'approve' });
  await seller.refuse(challenge, 'CONFLICT');
  await seller.refuse({ op: 'deliver', ...base, base: 0, note: 'No escrow confirmation.', files: [] }, 'CONFLICT');
  assert.equal((await snapshot()).funding, null);
  const funding = { ...base, op: 'fund', amount: quote.buyerTotal, currency: price.currency, payee: seller.address };
  await buyer.act(funding);
  const state = await snapshot();
  assert.equal(state.phase, 'funded');
  assert.equal(state.pending, null);
  const held = state.funding;
  assert.match(held.reference, /^[a-f0-9]{32}$/);
  assert.ok(Number.isSafeInteger(held.at) && held.at > 0);
  assert.deepEqual(held, { ...price, ...base, quote, provider, ledger, buyer: buyer.address, seller: seller.address,
    op: 'fund', delivery: null, reference: held.reference, at: held.at });
  Object.assign(ctx, { agreement, base, held, offer: seq });
}

export async function translations(ctx) {
  const { host, base, snapshot, space } = ctx;
  const file = host.client.newId();
  const source = 'Visits are free.\r\n\r\nFor step-free access, use the garden door.\r\n';
  await host.buyer.act({ op: 'say', space, text: source });
  const copies = [Buffer.from('Visitas gratis.\r\n\r\nUtilice la puerta del jardín.\r\n'),
    Buffer.from('La entrada es gratuita.\r\n')];
  const versions = [];
  let delivery = 0;
  for (const [i, bytes] of copies.entries()) {
    const put = { op: 'put', space, file, base: i, name: 'gallery.txt', content: bytes.toString('base64') };
    const entry = await host.seller.act(put);
    const ref = { file, version: i + 1, digest: sum(bytes) };
    assert.deepEqual(entry, { space, seq: entry.seq, ...ref });
    const action = { op: 'deliver', ...base, base: delivery, note: 'Revision ' + (i + 1), files: [ref] };
    delivery = (await host.seller.act(action)).seq;
    assert.deepEqual((await snapshot()).delivery, { seq: delivery, actor: host.seller.address,
      note: action.note, files: [ref] });
    versions.push({ seq: entry.seq, delivery, ref, bytes });
  }
  Object.assign(ctx, { delivery, versions, evidence: [ctx.offer, ...versions.map(v => v.seq)] });
}

export async function readOriginals(actor, ctx) {
  for (const { ref, bytes } of ctx.versions) {
    const { file, version, digest } = ref;
    const copy = await actor.act({ op: 'get', space: ctx.space, file, version });
    assert.deepEqual(copy, { file, version, name: 'gallery.txt', size: bytes.length,
      digest, content: bytes.toString('base64') });
    report.verifiedBytes += bytes.length;
  }
}

export function inspect(host, openEscrow, receipts) {
  assert.equal(host.site, null);
  const ledger = openEscrow({ dir: host.escrow, provider: host.provider, mode: 'existing',
    arbitrator: host.arbitrator.address, ...(host.explicitRules ? { rules: host.explicitRules } : {}) });
  try {
    assert.equal(ledger.id, host.ledger);
    for (const receipt of receipts) {
      assert.deepEqual(ledger.lookup(receipt.reference), receipt);
      report.ledgerReads++;
    }
  } finally { ledger.close(); }
}

export function measure(host) {
  assert.equal(host.site, null);
  function size(dir) {
    return readdirSync(dir).reduce((total, name) => total + statSync(join(dir, name)).size, 0);
  }
  report.storeBytes += size(host.dir);
  report.ledgerBytes += size(host.escrow);
}

export function save(dir, key, ctx, name, expected, transport) {
  const { host, space } = ctx;
  const path = join(dir, name);
  const { result } = cli(dir, ['save-receipts', '--origin', host.site.origin, '--provider', host.provider,
    '--transport', transport, '--key', key, '--space', space, '--output', path]);
  const bytes = readFileSync(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(result.digest, sum(bytes));
  assert.equal(result.authenticated, false);
  assert.equal(result.count, expected.length);
  const receipts = expected.map(item => ({ ...item, buyer: 'buyer', seller: 'seller' }));
  const copy = { format: 'trade-receipts-v1', authenticated: false, rules: host.explicitRules ?? rules, receipts };
  assert.deepEqual(JSON.parse(bytes), copy);
  report.copyBytes += bytes.length;
  return { path, digest: result.digest, copy };
}

export function reopen(dir, saved) {
  const { path, digest, copy } = saved;
  const { result } = cli(dir, ['show-receipts', '--input', path, '--digest', digest]);
  assert.match(result.notice, /no independent/i);
  assert.deepEqual(result, { ...copy, digest, notice: result.notice });
  report.offlineCopies++;
  report.offlineReceipts += result.receipts.length;
}
