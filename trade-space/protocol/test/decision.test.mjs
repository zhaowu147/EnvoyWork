import assert from 'node:assert/strict';
import { createPrivateKey, sign as signRaw } from 'node:crypto';
import test from 'node:test';
import {
  agreementBytes, allocation35, answerWindowMs, digest, generateIdentity, newId, quote, sign, tariff,
} from '../client.mjs';
import { parseJSON, verify } from '../verify.mjs';

const invalid = { code: 'INVALID', message: 'INVALID' };
const provider = 'a'.repeat(32);
const space = 'c'.repeat(32);
const rules = 'trade-3.5';
const price = {
  amount: 10000, currency: 'USD', plan: 'standard', escrowBps: 5000,
  platformBps: 5000, payment: 'bank', payout: 'bank',
};
const revision = { file: 'd'.repeat(32), version: 2, digest: 'e'.repeat(64) };
const identity = await generateIdentity();
const recent = { op: 'recent', space, before: 0 };
const refer = { op: 'refer', space, seqs: [9, 7], files: [revision] };
const decide = {
  op: 'decide', space, agreement: newId() + newId(), case: 11, answer: 12, sellerBps: 6000,
  reason: 'Compare both paragraphs with the approved sample.', evidence: [7, 9],
};
const signHere = action => sign(identity, provider, action);
const reverse = value => Object.fromEntries(Object.entries(value).reverse());

test('3.5 binds the exact rule, human, answer window and recomputed price to a separate digest', async () => {
  assert.equal(answerWindowMs, 259200000);
  assert.ok(Object.isFrozen(tariff));
  assert.deepEqual(tariff, {
    standardBps: 200, flat: 500, platform: 200, cardBps: 100, fastBps: 50, legacyAdvance: 100,
  });
  const action = {
    op: 'offer', space, base: 0, terms: 'One revision.\nKeep the source.', files: [revision],
    amount: 12375, currency: 'EUR', plan: 'standard', escrowBps: 3333,
    platformBps: 7525, payment: 'card', payout: 'fast',
  };
  const base = {
    provider, ledger: 'b'.repeat(32), buyer: 'trade1_' + 'A'.repeat(43),
    seller: 'trade1_' + 'B'.repeat(42) + 'A', seq: 7, action,
  };
  const arbitrator = 'trade1_' + 'C'.repeat(42) + 'A';
  const input = { ...base, arbitrator, rules };
  const bytes = agreementBytes(reverse({ ...input, action: reverse(action) }));
  assert.equal(bytes.length, 894);
  assert.equal(await digest(bytes), '20b219207cf1ec5959549ad0b693cf15ca026514726c64441758eafd96c52153');
  assert.notDeepEqual(agreementBytes({ ...base, arbitrator }), bytes);
  assert.notDeepEqual(agreementBytes({ ...input, arbitrator: identity.address }), bytes);
  for (const bad of [{ ...base, rules }, { ...input, arbitrator: base.buyer },
    { ...input, rules: 'trade-3.3' }, { ...input, rules: undefined }, { ...input, answerWindowMs }]) {
    assert.throws(() => agreementBytes(bad), invalid);
  }
});

test('the single decision uses only original charges, including extremes and half-cent rounding', () => {
  const expected = {
    buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
    keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
    buyerCost: 0, sellerCost: 0, buyerReturn: 4080, sellerReturn: 5880,
  };
  assert.deepEqual(allocation35(price, 6000), expected);
  assert.deepEqual(allocation35({ ...price, buyerDeposit: 100, formal: true }, 6000), expected);
  const round = (n, rate) => Number((BigInt(n) * BigInt(rate) + 5000n) / 10000n);
  for (const input of [
    { ...price, amount: 1, platformBps: 10000, escrowBps: 10000 },
    { ...price, amount: 12375, payment: 'card', payout: 'fast', platformBps: 7525 },
    { ...price, amount: 1e9, plan: 'flat', payout: 'fast', payment: 'card' },
  ]) {
    const q = quote(input);
    for (const rate of [0, 1, 3333, 5000, 9999, 10000]) {
      const result = allocation35(input, rate);
      const kept = [q.escrowFee, q.platformFee, q.paymentFee, q.payoutFee].map(n => round(n, rate));
      assert.deepEqual([result.keptEscrow, result.keptPlatform, result.keptPayment, result.keptPayout], kept);
      assert.equal(result.sellerReturn, round(q.sellerNet, rate));
      assert.equal(result.buyerReturn + result.sellerReturn + kept.reduce((x, y) => x + y), q.buyerTotal);
      assert.equal(result.buyerCost + result.sellerCost, 0);
    }
  }
  for (const bad of [-0, -1, 10001, '5', null, 1.25]) assert.throws(() => allocation35(price, bad), invalid);
});

test('new actions sign exact ordered fields and protect citations and the answer against replacement', async () => {
  const privateKey = createPrivateKey({ key: Buffer.from(identity.privateKey, 'base64url'), type: 'pkcs8', format: 'der' });
  for (const action of [
    { op: 'create', title: 'Sample', role: 'seller', rules },
    { op: 'request', space, creator: identity.address, rules },
    recent, { ...recent, before: 20 }, refer, decide, { ...decide, answer: 0 },
  ]) {
    const { signature, ...body } = await signHere(reverse(action));
    const bytes = Buffer.from('envoywork.trade.3.1.action\n' + JSON.stringify({ ...body, action }));
    assert.ok(signRaw(null, bytes, privateKey).toString('base64url') === signature);
    assert.deepEqual(verify(parseJSON(JSON.stringify({ ...body, signature })), provider).action, action);
    for (const field of Object.keys(action)) {
      const missing = { ...action };
      delete missing[field];
      await assert.rejects(signHere(missing), invalid);
    }
    await assert.rejects(signHere({ ...action, unexpected: true }), invalid);
  }
  const packet = await signHere(decide);
  for (const changes of [{ answer: 0 }, { sellerBps: 0 }, { evidence: [9, 7] }, { reason: 'Changed' }]) {
    assert.throws(() => verify({ ...packet, action: { ...decide, ...changes } }, provider), invalid);
  }
  for (const changes of [{ case: 0 }, { answer: -1 }, { answer: -0 }, { answer: 1.5 }, { sellerBps: 10001 },
    { reason: ' ' }, { reason: 'é'.repeat(1025) }, { evidence: [] }, { proposal: 1 }, { fee: 100 }]) {
    await assert.rejects(signHere({ ...decide, ...changes }), invalid);
  }
  for (const before of [-1, -0, 1.5, 2 ** 53, '0']) await assert.rejects(signHere({ ...recent, before }), invalid);
});

test('refer permits 12 event references and 24 exact revisions with multiple versions of the same file', async () => {
  const files = Array.from({ length: 24 }, (_, i) => ({ ...revision, version: i + 1 }));
  const seqs = Array.from({ length: 12 }, (_, i) => i + 1);
  const action = structuredClone({ ...refer, files, seqs });
  const signed = signHere(action);
  action.files.reverse();
  action.seqs.pop();
  const packet = await signed;
  assert.deepEqual(verify(packet, provider).action, { ...refer, files, seqs });
  assert.throws(() => verify({ ...packet, action }, provider), invalid);
  assert.throws(() => verify({ ...packet, action: { ...packet.action, seqs: new Proxy(seqs, {}) } }, provider), invalid);
  for (const valid of [{ files: [], seqs }, { files, seqs: [] }]) assert.ok(await signHere({ ...refer, ...valid }));
  for (const bad of [
    { files: [], seqs: [] }, { files: [...files, { ...revision, version: 25 }] }, { seqs: [...seqs, 13] },
    { files: [revision, revision] }, { files: [{ ...revision, version: 0 }] }, { files: [{ ...revision, digest: 'X' }] },
    { files: [revision, { ...revision, digest: 'a'.repeat(64) }] }, { files: Array(1) }, { seqs: [1, 1] },
    { seqs: [0] }, { seqs: [2 ** 53] }, { seqs: Array(1) }, { seqs: Object.assign([1], { extra: 1 }) },
  ]) await assert.rejects(signHere({ ...refer, ...bad }), invalid);
  const offer = { op: 'offer', space, base: 0, terms: 'Version', ...price };
  await assert.rejects(signHere({ ...offer, files: files.slice(0, 2) }), invalid);
  await assert.rejects(signHere({ ...offer, files: files.slice(0, 13).map(f => ({ ...f, file: newId() })) }), invalid);
});
