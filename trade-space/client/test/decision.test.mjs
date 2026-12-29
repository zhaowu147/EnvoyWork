import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { start } from '../../gateway/index.mjs';
import { answerWindowMs, digest, newId, tariff } from '../../protocol/client.mjs';
import { checkedDeal, verifyDealHistory } from '../deal.mjs';
import { checkRuling, guide, targets, verifyRecent, verifyReferences, verifyTargets } from '../decision.mjs';
import { run } from '../index.mjs';
import { commands, local } from './host.mjs';

const fresh = () => mkdtempDisposableSync(join(tmpdir(), 'trade-decision-'));
const rules = 'trade-3.5';
const terms = {
  currency: 'USD', amount: 10000, escrowBps: 5000, platformBps: 5000, payment: 'bank', payout: 'bank',
};
const price = { ...terms, plan: 'standard' };

test('offline price and allocation checks keep each plan distinct and never add advances', async () => {
  using temp = fresh();
  const { cli } = commands(temp.path);
  const plans = (await cli(['compare'], terms)).result;
  assert.equal(plans.standard.buyerTotal, 10200);
  assert.equal(plans.standard.sellerNet, 9800);
  assert.equal(plans.standard.combinedFee, 400);
  assert.equal(plans.standard.effectivePercent, '4.00%');
  assert.equal(plans.flat.combinedFee, tariff.flat + tariff.platform);
  const small = (await cli(['compare'], { ...price, amount: 300 })).result;
  assert.ok(small.standard.available && !small.flat.available);
  await cli(['compare'], { ...price, amount: 300.5 }, 'INVALID');
  await cli(['compare'], { ...price, platformBps: -1 }, 'INVALID');
  for (const sellerBps of [0, 1, 3333, 6000, 9999, 10000]) {
    const { result: r } = await cli(['allocation'], { ...price, rules, sellerBps });
    assert.equal(r.buyerCost + r.sellerCost, 0);
    assert.equal(r.buyerReturn + r.sellerReturn + r.keptEscrow + r.keptPlatform, 10200);
    if (sellerBps === 6000) assert.deepEqual([r.buyerReturn, r.sellerReturn], [4080, 5880]);
  }
  await cli(['allocation'], { ...price, rules, sellerBps: 6000, buyerDeposit: 100 }, 'INVALID');
});

test('provider time at the exact boundary, a late answer and a stale human choice', () => {
  const actor = 'human';
  const site = { rules, arbitrator: actor };
  const dispute = { seq: 8, actor: 'buyer', answerDue: 5000, delivery: 7 };
  const deal = { phase: 'funded', buyer: 'buyer', seller: 'seller', dispute,
    offer: { seq: 4, agreement: 'terms', action: price } };
  const action = { answer: 0, case: 8, agreement: 'terms', evidence: [4, 7] };
  const guidance = (actor, now) => guide(deal, site, actor, actor, { now });
  assert.throws(() => checkRuling(deal, action, 4999), { code: 'CONFLICT' });
  assert.equal(guidance(actor, 4999).remainingMs, 1);
  assert.deepEqual(guidance(actor, 4999).next, []);
  checkRuling(deal, action, 5000);
  assert.deepEqual(guidance(actor, 5000).next, ['decide']);
  assert.ok(guidance('seller', 5001).next.includes('answer'));
  dispute.answer = { seq: 9 };
  assert.throws(() => checkRuling(deal, action, 5001), { code: 'CONFLICT' });
  checkRuling(deal, { ...action, answer: 9 }, 5001);
});

test('3.5 current, human decision, contested cancellation and interrupted execution across HTTP and MCP', async t => {
  using temp = fresh();
  const { key, dir, client, cli } = commands(temp.path);
  const [buyer, seller, agent, arbitrator, reviewer] = await Promise.all(
    ['buyer', 'seller', 'agent', 'human', 'reviewer'].map(key));
  const config = { dir: join(dir, 'orders'), escrowDir: join(dir, 'ledger'), reviewer, arbitrator, rules };
  for (const folder of [config.dir, config.escrowDir]) mkdirSync(folder, { mode: 0o700 });
  let site = await start({ ...config, mode: 'create' });
  const user = (name, transport, as) => (...args) => client(site, name, transport, as)(...args);
  const buyerCLI = user('buyer', 'mcp');
  const sellerCLI = user('seller', 'http');
  const human = user('human', 'mcp');
  const delegate = user('agent', 'http', seller);
  const review = user('reviewer', 'http');
  const send = (call, action, error) => call(['action'], action, error);
  const output = join(dir, 'copy.json');
  let fileDigest;
  try {
    const descriptor = (await cli(['describe', '--origin', site.origin])).result;
    assert.equal(descriptor.rules, rules);
    const list = { op: 'list', after: '' };
    const { space } = (await send(sellerCLI, { op: 'create', rules, role: 'seller', title: 'Table' })).result;
    const current = ['current', '--space', space];
    const recent = { op: 'recent', space, before: 0 };
    const history = { op: 'history', space, after: 0 };
    const upload = ['upload', '--space', space, '--input', 'table.txt'];
    const save = ['save-receipts', '--space', space, '--output', output];
    await send(sellerCLI, recent, 'DENIED');
    const request = (await send(buyerCLI, { op: 'request', rules, space, creator: seller })).result;
    await send(sellerCLI, { op: 'admit', space, candidate: buyer });
    await send(sellerCLI, { op: 'grant', space, agent, until: Date.now() + 120000 });
    await human(current, '', 'DENIED');
    const before = (await delegate(current)).result;
    assert.ok(before.recent.capacity.canFund && !before.recent.capacity.reserved);
    const text = join(dir, 'table.txt');
    writeFileSync(text, 'Example');
    const first = (await delegate(upload)).result;
    const ref = ({ file, digest, version }) => ({ file, digest, version });
    const offer = { op: 'offer', space, base: 0, terms: 'First draft', files: [ref(first)], ...price };
    const original = (await send(buyerCLI, offer)).deal.offer;
    const revised = (await send(sellerCLI, { ...offer, base: original.seq, terms: 'Use the sample' })).deal.offer;
    const base = { space, agreement: revised.agreement };
    await send(buyerCLI, { op: 'approve', space, agreement: original.agreement }, 'CONFLICT');
    for (const owner of [sellerCLI, buyerCLI]) await send(owner, { op: 'approve', ...base });
    await send(buyerCLI, { op: 'fund', ...base, payee: seller, amount: 10200, currency: 'USD' });
    assert.equal((await send(buyerCLI, recent)).result.capacity.reserved, true);
    writeFileSync(text, 'First delivery');
    const earlier = (await sellerCLI([...upload, '--file', first.file, '--base', '1'])).result;
    const prior = await send(sellerCLI, { op: 'deliver', ...base, base: 0, note: 'One row', files: [ref(earlier)] });
    writeFileSync(text, 'Revised delivery');
    const second = (await sellerCLI([...upload, '--file', first.file, '--base', '2'])).result;
    const delivered = await send(sellerCLI, { op: 'deliver', ...base, base: prior.result.seq, note: 'Two rows', files: [ref(second)] });
    const delivery = delivered.result.seq;
    const refer = { op: 'refer', space, seqs: [second.seq], files: [ref(second), ref(first)] };
    const { result: versions, citations: cited } = await send(delegate, refer);
    assert.equal(cited[0].speaker, 'seller');
    assert.ok(cited[0].delegated && !cited[1].delegated);
    assert.deepEqual(cited.map(c => c.version), [1, 3]);
    assert.deepEqual(versions.events.map(e => e.seq), [first.seq, second.seq]);
    assert.throws(() => verifyReferences(refer, { events: versions.events.slice(1) }), { code: 'UNAVAILABLE' });
    await send(review, { ...refer, files: [{ ...ref(second), digest: first.digest }] }, 'CONFLICT');
    await send(delegate, { ...refer, seqs: [request.seq, delivery] });
    const note = { op: 'say', space, text: 'Context' };
    for (let i = delivery + 1; i <= 109; i++) {
      const result = await run(['action', '--origin', site.origin, '--provider', site.provider, '--key', join(dir, 'buyer')],
        Readable.from([Buffer.from(JSON.stringify(note))]));
      assert.ok(result.ok && result.result.seq === i);
      if (![39, 40, 41, 109].includes(i)) continue;
      const view = (await delegate(current)).result;
      assert.equal(view.recent.events.length, 20);
      assert.equal(view.recent.events.at(-1).seq, i);
      assert.equal(view.recent.next, i - 19);
      assert.equal(view.recent.capacity.reserved, false);
      assert.deepEqual(view.references.map(e => e.seq), [first.seq, revised.seq, second.seq, delivery]);
      assert.equal(view.deal.delivery.files[0].version, 3);
      assert.throws(() => verifyTargets(view.deal, view.references.slice(1)), { code: 'UNAVAILABLE' });
      assert.throws(() => verifyRecent(recent, { ...view.recent, next: i }), { code: 'UNAVAILABLE' });
      const older = (await send(buyerCLI, { ...recent, before: view.recent.next })).result;
      assert.equal(older.events.at(-1).seq, i - 20);
    }
    await send(sellerCLI, { op: 'pause', ...base });
    const cancellation = (await send(buyerCLI, { op: 'cancel', ...base })).result.seq;
    const challenge = { op: 'challenge', ...base, base: 0, delivery, reason: 'Missing table', evidence: [revised.seq, delivery] };
    await send(delegate, challenge, 'DENIED');
    await send(buyerCLI, { ...challenge, evidence: [request.seq] }, 'CONFLICT');
    const retracted = (await send(buyerCLI, challenge)).result.seq;
    await send(buyerCLI, { op: 'retract', ...base, case: retracted });
    const opened = (await send(buyerCLI, { ...challenge, base: retracted })).result.seq;
    const dispute = { ...base, case: opened };
    const at = (await human(current)).result;
    assert.ok(at.deal.paused.includes(seller));
    assert.equal(at.deal.dispute.answerDue, at.references.find(e => e.seq === opened).at + answerWindowMs);
    assert.equal((await send(review, list)).result.spaces[0].activity.step, 'answer');
    const decide = { op: 'decide', ...dispute, answer: 0, sellerBps: 6000,
      reason: 'Reviewed sample and actual revision', evidence: [revised.seq, delivery] };
    await send(human, decide, 'CONFLICT');
    await send(review, decide, 'DENIED');
    await send(buyerCLI, { op: 'deposit', ...dispute, proposal: opened, currency: 'USD', payer: buyer, amount: 100 }, 'INVALID');
    const answerAction = { op: 'answer', ...dispute, evidence: [second.seq], reason: 'Review the table' };
    const reply = await send(sellerCLI, answerAction);
    const answer = reply.result.seq;
    assert.equal(reply.recorded, undefined);
    assert.equal(reply.deal.dispute.answer.seq, answer);
    // The same recorded request survives a failed post-read. Only the read is interrupted.
    let answered = false;
    const relay = await local(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const op = body && JSON.parse(body).action.op;
      if (op === 'deal' && answered) return res.destroy();
      const upstream = await fetch(site.origin + req.url, {
        method: req.method, headers: { 'content-type': 'application/json' }, body,
      });
      if (op === 'answer') answered = true;
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
    });
    try {
      const limited = client({ ...site, origin: relay.origin }, 'seller');
      const readFailed = await limited(['action', '--rid', reply.rid], answerAction, 'UNAVAILABLE');
      assert.ok(readFailed.recorded && !readFailed.uncertain && readFailed.result.seq === answer);
    } finally {
      await relay.close();
    }
    const check = await sellerCLI(['receipt', '--space', space, '--target', reply.rid]);
    assert.equal(check.result.seq, answer);
    await send(human, decide, 'CONFLICT');
    decide.answer = answer;
    await send(human, { ...decide, evidence: [revised.seq] }, 'CONFLICT');
    const ruling = await send(human, decide);
    const decision = ruling.result.seq;
    assert.equal(ruling.recorded, undefined);
    assert.equal(ruling.deal.dispute.ruling.seq, decision);
    const recovered = await human(['receipt', '--space', space, '--target', ruling.rid]);
    assert.equal(recovered.result.seq, decision);
    await send(human, decide, 'CONFLICT');
    assert.equal((await send(buyerCLI, list)).result.spaces[0].activity.step, 'execution');
    const { result: inspect, guidance } = await review(current);
    const deliveredNote = guidance.citations.find(row => row.seq === delivery);
    assert.equal(deliveredNote.excerpt, 'Two rows');
    assert.ok(deliveredNote.at > 0 && !deliveredNote.truncated);
    t.diagnostic(JSON.stringify({ currentBytes: Buffer.byteLength(JSON.stringify(inspect)), pins: inspect.references.length }));
    assert.equal(inspect.deal.dispute.ruling.answer, answer);
    assert.equal(inspect.deal.dispute.ruling.seq, decision);
    assert.deepEqual((await delegate(current)).guidance.next, []);
    const execute = { op: 'execute', ...dispute, buyer, seller, currency: 'USD', decision,
      sellerBps: 6000, buyerReturn: 4080, sellerReturn: 5880 };
    await send(human, execute, 'DENIED');
    await send(sellerCLI, execute, 'CONFLICT');
    await send(buyerCLI, { ...execute, decline: cancellation }, 'DENIED');
    execute.decline = cancellation;
    await send(sellerCLI, { ...execute, sellerReturn: 5881 }, 'CONFLICT');
    const offline = join(dir, 'offline');
    renameSync(config.escrowDir, offline);
    let attempt;
    try {
      attempt = await send(sellerCLI, execute);
      assert.equal(attempt.deal.pending?.op, 'execute');
      assert.equal(attempt.deal.cancellation, null);
      await buyerCLI(save, '', 'CONFLICT');
    } finally {
      renameSync(offline, config.escrowDir);
    }
    await site.close();
    site = await start({ ...config, mode: 'existing' });
    const replay = await sellerCLI(['action', '--rid', attempt.rid], execute);
    assert.equal(replay.deal.pending.reference, attempt.deal.pending.reference);
    const finished = (await send(buyerCLI, { op: 'reconcile', space, target: attempt.deal.pending.reference })).deal;
    assert.equal(finished.phase, 'resolved');
    assert.equal(finished.settlement.allocation.sellerReturn, 5880);
    assert.equal((await send(review, list)).result.spaces[0].activity.step, 'finished');
    const read = (await human(current)).result;
    const historyPage = (await send(buyerCLI, { ...history, after: 109 })).result;
    assert.equal(historyPage.events.filter(e => e.op === 'settled').length, 1);
    assert.equal(historyPage.events.filter(e => e.op === 'answer').length, 1);
    assert.equal(historyPage.events.filter(e => e.op === 'decide').length, 1);
    for (const change of [
      d => { d.dispute.ruling.answer = 0; },
      d => { d.dispute.ruling.evidence = [delivery]; },
      d => { d.settlement.allocation.buyerReturn++; },
      d => { d.settlement.proposal = opened; },
      d => { d.settlement.decision = opened; },
      d => { d.dispute.deposits = []; },
    ]) {
      const changed = structuredClone(read.deal);
      change(changed);
      await assert.rejects(checkedDeal(changed, descriptor, space, buyer), { code: 'UNAVAILABLE' });
    }
    const invalid = structuredClone(historyPage);
    invalid.events.find(e => e.seq === opened).data.answerDue++;
    await assert.rejects(verifyDealHistory(invalid, descriptor), { code: 'UNAVAILABLE' });
    assert.ok(targets(read.deal).files.length === 2);
    await send(sellerCLI, { op: 'revoke', agent, space });
    await delegate(current, '', 'DENIED');
    await send(buyerCLI, { op: 'close', space });
    assert.equal((await review(current)).result.recent.state, 'closed');
    const copy = (await buyerCLI(save)).result;
    assert.equal(copy.count, 2);
    assert.equal(statSync(output).mode & 0o777, 0o600);
    fileDigest = copy.digest;
  } finally {
    await site.close();
  }

  const copy = (await cli(['show-receipts', '--input', output, '--digest', fileDigest])).result;
  assert.equal(copy.rules, rules);
  assert.equal(copy.authenticated, false);
  const bytes = readFileSync(output);
  assert.ok(!bytes.includes('trade1_') && !bytes.includes('Reviewed sample'));
  assert.equal(await digest(bytes), fileDigest);
  copy.receipts[1].allocation.sellerReturn++;
  writeFileSync(output, JSON.stringify({
    format: copy.format, rules, authenticated: false, receipts: copy.receipts,
  }));
  await cli(['show-receipts', '--input', output], '', 'INVALID');
});
