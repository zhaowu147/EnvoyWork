import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { start } from '../../gateway/index.mjs';
import { digest, newId } from '../../protocol/client.mjs';
import { checkedDeal, verifyDealHistory } from '../deal.mjs';
import { commands } from './host.mjs';

const fresh = () => mkdtempDisposableSync(join(tmpdir(), 'trade-case-'));
const rules = 'trade-3.3';
const pricing = {
  amount: 10000, currency: 'USD', plan: 'standard', escrowBps: 5000, platformBps: 5000,
  payment: 'bank', payout: 'bank',
};

test('offline allocation separates principal, retained fees and unused advances', async () => {
  using temp = fresh();
  const { cli } = commands(temp.path);
  const values = { ...pricing, sellerBps: 6000, buyerDeposit: 100, sellerDeposit: 100, formal: true };
  const calculate = fields => cli(['allocation'], { ...values, ...fields });
  assert.deepEqual((await calculate({})).result, {
    buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
    keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
    buyerCost: 60, sellerCost: 40, buyerReturn: 4120, sellerReturn: 5940,
  });
  for (const sellerBps of [0, 1, 3333, 6000, 9999, 10000]) {
    const { result: r } = await calculate({ sellerBps });
    assert.equal(r.buyerReturn + r.sellerReturn + r.keptEscrow + r.keptPlatform + r.keptPayment + r.keptPayout
      + r.buyerCost + r.sellerCost, 10400);
  }
  await cli(['allocation'], { ...values, sellerDeposit: 0 }, 'INVALID');
  await cli(['allocation'], { ...values, formal: 1 }, 'INVALID');
  await cli(['allocation'], { ...values, sellerBps: 10001 }, 'INVALID');
});

async function exercise(path, outcome, t) {
  const { key, dir, client, cli } = commands(path);
  const buyer = await key('buyer');
  const seller = await key('seller');
  const arbitrator = await key('human');
  const reviewer = await key('reviewer');
  const agent = await key('agent');
  const config = { dir: join(dir, 'records'), escrowDir: join(dir, 'ledger'), reviewer, arbitrator, port: 0 };
  for (const folder of [config.dir, config.escrowDir]) mkdirSync(folder, { mode: 0o700 });
  const formal = outcome === 'formal';
  let site = await start({ ...config, mode: 'create' });
  const user = (name, transport, as) => (...args) => client(site, name, transport, as)(...args);
  const buy = user('buyer', 'mcp');
  const sell = user('seller', 'http');
  const human = user('human', 'mcp');
  const review = user('reviewer', 'http');
  const delegate = user('agent', 'http', seller);
  const send = (call, action, error) => call(['action'], action, error);
  let fileDigest;
  const output = join(dir, 'receipts.json');
  try {
    const info = (await cli(['describe', '--origin', site.origin, '--transport', 'mcp'])).result;
    assert.ok(info.rules === rules && info.arbitrator === arbitrator && info.reviewer === reviewer);
    const creator = formal ? buy : sell;
    const applicant = formal ? sell : buy;
    const title = 'Two language brochure';
    const { space } = (await send(creator, { op: 'create', rules, title, role: formal ? 'buyer' : 'seller' })).result;
    const preview = await send(applicant, { op: 'preview', space });
    assert.equal(preview.result.rules, rules);
    const request = await send(applicant, { op: 'request', rules, space, creator: preview.result.creator });
    await send(creator, { op: 'admit', space, candidate: formal ? seller : buyer });
    const read = { op: 'deal', space };
    const list = { op: 'list', after: '' };
    assert.equal((await send(human, list)).result.spaces.length, 0);
    await send(human, read, 'DENIED');
    await send(sell, { op: 'grant', space, agent, until: Date.now() + 300000 });
    const terms = 'Translate all three paragraphs';
    const proposal = await send(sell, { op: 'offer', space, base: 0, terms, files: [], ...pricing });
    const { agreement } = proposal.deal.offer;
    assert.equal(proposal.guidance.advanceEach, 100);
    const base = { space, agreement };
    for (const owner of [buy, sell]) await send(owner, { ...base, op: 'approve' });
    const save = ['save-receipts', '--space', space, '--output', output];
    await buy(save, '', 'CONFLICT');
    await send(buy, { ...base, op: 'fund', amount: 10200, currency: 'USD', payee: seller });
    let delivery = 0;
    const evidence = [];
    if (formal) {
      const file = newId();
      for (const [i, text] of ['One. Two. Three.', 'One. Three.'].entries()) {
        writeFileSync(join(dir, 'revision.txt'), text);
        const upload = await sell(['upload', '--input', 'revision.txt', '--space', space, '--file', file, '--base', String(i)]);
        evidence.push(upload.result.seq);
        const files = [{ file, version: i + 1, digest: upload.result.digest }];
        delivery = (await send(sell, { ...base, op: 'deliver', base: delivery, note: '', files })).result.seq;
      }
      await send(buy, { ...base, op: 'pause' });
    } else {
      evidence.push(proposal.result.seq);
    }
    const challenge = { op: 'challenge', ...base, base: 0, delivery, reason: 'Missing paragraph', evidence };
    await send(delegate, challenge, 'DENIED');
    await send(buy, { ...challenge, evidence: [request.result.seq] }, 'CONFLICT');
    if (formal) {
      const first = await send(buy, challenge);
      const retracted = await send(buy, { ...base, op: 'retract', case: first.result.seq });
      assert.ok(retracted.deal.dispute.retracted && retracted.deal.paused.includes(buyer));
      await send(buy, challenge, 'CONFLICT');
      challenge.base = first.result.seq;
    }
    const opened = await send(buy, challenge);
    const active = { ...base, case: opened.result.seq };
    assert.equal((await send(human, list)).result.spaces.length, 1);
    assert.deepEqual((await send(delegate, read)).guidance.next, []);
    await send(human, { op: 'audit', space, after: 0 }, 'DENIED');
    await send(human, { op: 'say', space, text: 'No' }, 'DENIED');
    if (formal) {
      const { files } = (await send(human, read)).result.delivery;
      await human(['download', '--space', space, '--file', files[0].file, '--version', '2',
        '--digest', files[0].digest, '--output', 'inspected.txt']);
      assert.ok(readFileSync(join(dir, 'inspected.txt'), 'utf8') === 'One. Three.');
    }
    const mediate = { ...active, op: 'mediate', sellerBps: 6000, reason: 'Partial translation', evidence };
    await send(human, mediate, 'CONFLICT');
    await send(sell, { ...active, op: 'answer', reason: 'The supplied text changed', evidence });
    await send(review, mediate, 'DENIED');
    await send(sell, mediate, 'DENIED');
    const mediated = await send(human, mediate);
    const receipt = await human(['receipt', '--space', space, '--target', mediated.rid]);
    assert.equal(receipt.result.seq, mediated.result.seq);
    const proposed = { ...active, proposal: mediated.result.seq };
    const response = { ...proposed, op: 'respond', reason: 'Reviewed the revisions' };
    const firstReply = await send(buy, { ...response, agree: outcome === 'mutual' });
    if (outcome === 'mutual') assert.ok(firstReply.guidance.proposed);
    else {
      assert.equal(firstReply.guidance.proposed, undefined);
      assert.equal(firstReply.guidance.proposalStatus, 'historical');
      assert.deepEqual(firstReply.guidance.awaitingResponse, ['seller']);
    }
    const deposit = { ...proposed, op: 'deposit', amount: 100, currency: 'USD', payer: buyer };
    await send(buy, deposit, 'CONFLICT');
    let latest = await send(sell, { ...response, agree: true });
    if (outcome !== 'mutual') {
      await send(sell, deposit, 'DENIED');
      latest = await send(buy, deposit);
      assert.equal(latest.deal.dispute.deposits.length, 1);
      assert.deepEqual(latest.guidance.awaitingAdvance, ['seller']);
      assert.equal(latest.guidance.proposed, undefined);
      const rule = { ...proposed, op: 'rule', reason: 'The supplied evidence supports this split', sellerBps: 6000, evidence };
      await send(human, rule, 'CONFLICT');
      if (formal) {
        const offline = join(dir, 'offline');
        renameSync(config.escrowDir, offline);
        let attempt;
        try {
          attempt = await send(sell, { ...deposit, payer: seller });
          assert.ok(attempt.deal.pending?.payer === seller && attempt.deal.dispute.deposits.length === 1);
          await buy(save, '', 'CONFLICT');
          assert.ok(!existsSync(output));
        } finally {
          renameSync(offline, config.escrowDir);
        }
        await site.close();
        site = await start({ ...config, mode: 'existing' });
        const target = attempt.deal.pending.reference;
        const retry = await sell(['action', '--rid', attempt.rid], { ...deposit, payer: seller });
        assert.ok(retry.deal.pending.reference === target);
        const recovery = await send(buy, { op: 'reconcile', space, target });
        assert.ok(recovery.deal.dispute.deposits[1].reference === target && !recovery.deal.pending);
        latest = await send(human, rule);
        assert.ok(!latest.deal.settlement && latest.deal.phase === 'funded');
      }
    }
    let settled;
    if (outcome === 'refund') {
      const cancel = await send(sell, { ...base, op: 'cancel' });
      settled = await send(buy, { ...base, op: 'refund', request: cancel.result.seq, payee: buyer, amount: 10200, currency: 'USD' });
      assert.equal(settled.deal.phase, 'refunded');
      assert.equal(settled.deal.settlement.allocation.buyerReturn, 10300);
      assert.equal(settled.deal.settlement.allocation.sellerReturn, 0);
    } else {
      const execute = {
        ...active, op: 'execute', decision: formal ? latest.result.seq : proposed.proposal,
        sellerBps: 6000, currency: 'USD', buyer, seller, buyerReturn: formal ? 4120 : 4080, sellerReturn: formal ? 5940 : 5880,
      };
      await send(human, execute, 'DENIED');
      await send(sell, { ...execute, sellerReturn: execute.sellerReturn + 1 }, 'CONFLICT');
      await send(sell, { ...execute, decline: 1 }, 'CONFLICT');
      if (formal) {
        const cancel = { ...base, op: 'cancel' };
        const stale = (await send(buy, cancel)).result.seq;
        await send(buy, { ...base, op: 'withdraw', request: stale });
        const current = (await send(buy, cancel)).result.seq;
        const { guidance } = await send(sell, read);
        assert.deepEqual(guidance.next, ['refund', 'execute']);
        assert.equal(guidance.request, current);
        assert.equal(guidance.allocation.sellerReturn, 5940);
        assert.equal(guidance.refund.buyerReturn, 10300);
        assert.equal(guidance.refund.sellerReturn, 100);
        await send(sell, execute, 'CONFLICT');
        await send(sell, { ...execute, decline: stale }, 'CONFLICT');
        await send(sell, { ...execute, decline: 0 }, 'INVALID');
        await send(buy, { ...execute, decline: current }, 'DENIED');
        execute.decline = current;
      }
      let recorded;
      if (formal) {
        const offline = join(dir, 'offline');
        renameSync(config.escrowDir, offline);
        try {
          recorded = await send(sell, execute);
          assert.ok(recorded.deal.pending?.op === 'execute' && recorded.deal.cancellation === null);
          assert.equal(recorded.deal.settlement, null);
          await send(buy, { ...base, op: 'cancel' }, 'CONFLICT');
        } finally {
          renameSync(offline, config.escrowDir);
        }
        settled = await send(buy, { op: 'reconcile', space, target: recorded.deal.pending.reference });
      } else {
        recorded = settled = await send(sell, execute);
      }
      assert.ok(settled.deal.phase === 'resolved' && settled.deal.settlement.allocation.sellerReturn === execute.sellerReturn);
      assert.ok(!settled.deal.cancellation && !Object.hasOwn(settled.deal.settlement, 'decline'));
      const repeat = await sell(['action', '--rid', recorded.rid], execute);
      assert.ok(repeat.deal.settlement.reference === settled.deal.settlement.reference);
    }
    const history = (await send(human, { op: 'history', space, after: 0 })).result;
    const audit = await send(review, { op: 'audit', space, after: 0 });
    assert.ok(audit.result.entries.some(row => row.actor === arbitrator && row.op === 'history'));
    if (formal) {
      const command = history.events.find(e => e.op === 'execute');
      assert.equal(command.data.decline, history.events.findLast(e => e.op === 'cancel').seq);
      await rejectTampering(settled.deal, info, history);
      t.diagnostic(JSON.stringify({ snapshotBytes: Buffer.byteLength(JSON.stringify(settled.deal)) }));
    }
    await send(buy, { op: 'close', space });
    assert.equal((await send(human, read)).result.phase, settled.deal.phase);
    fileDigest = (await buy(save)).result.digest;
    await buy(save, '', 'CONFLICT');
    const copy = readFileSync(output, 'utf8');
    assert.ok([buyer, seller, arbitrator, reviewer, terms, title, 'reason', 'privateKey', 'evidence', dir]
      .every(value => !copy.includes(value)));
    assert.equal(statSync(output).mode & 0o777, 0o600);
    assert.equal(fileDigest, await digest(Buffer.from(copy)));
  } finally {
    await site.close();
  }
  const offline = await cli(['show-receipts', '--input', output, '--digest', fileDigest]);
  assert.ok(!offline.result.authenticated && offline.result.receipts.length === (formal ? 4 : outcome === 'refund' ? 3 : 2));
  await cli(['show-receipts', '--input', output, '--digest', 'a'.repeat(64)], '', 'CONFLICT');
  offline.result.receipts.at(-1).allocation.sellerReturn++;
  const bad = JSON.parse(readFileSync(output));
  bad.receipts = offline.result.receipts;
  writeFileSync(output, JSON.stringify(bad));
  await cli(['show-receipts', '--input', output], '', 'INVALID');
}

async function rejectTampering(deal, info, history) {
  for (const mutate of [
    d => { d.dispute.answer.actor = d.dispute.actor; },
    d => { d.dispute.proposal.actor = info.reviewer; },
    d => { d.dispute.ruling.seq = d.dispute.proposal.seq; },
    d => { d.dispute.responses[1].actor = d.dispute.responses[0].actor; },
    d => { d.dispute.deposits.pop(); },
    d => { d.dispute.deposits[1].payer = d.dispute.deposits[0].payer; },
    d => { d.dispute.deposits[0].fee++; },
    d => { d.dispute.evidence.push(d.dispute.seq); },
    d => { d.settlement.proposal++; },
    d => { d.settlement.sellerBps++; },
    d => { d.settlement.allocation.buyerReturn++; },
    d => { d.settlement.reference = d.funding.reference; },
    d => { d.dispute.delivery = 0; },
    d => { d.settlement.buyer = d.seller; },
  ]) {
    const copy = structuredClone(deal);
    mutate(copy);
    await assert.rejects(checkedDeal(copy, info, copy.space, copy.buyer), { code: 'UNAVAILABLE' });
  }
  for (const change of [
    events => { events.find(e => e.op === 'rule').data.evidence = [events.find(e => e.op === 'request').seq]; },
    events => { events.find(e => e.op === 'execute').data.buyerReturn++; },
    events => { events.find(e => e.op === 'execute').data.decline--; },
    events => { events.find(e => e.op === 'settled').data.agreement = 'a'.repeat(64); },
  ]) {
    const changed = structuredClone(history);
    change(changed.events);
    await assert.rejects(verifyDealHistory(changed, info), { code: 'UNAVAILABLE' });
  }
}

for (const outcome of ['formal', 'mutual', 'refund']) {
  test('3.3 review, ' + outcome + ' resolution and offline receipt inspection', async t => {
    using temp = fresh();
    await exercise(temp.path, outcome, t);
  });
}
