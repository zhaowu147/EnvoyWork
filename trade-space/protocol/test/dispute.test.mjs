import assert from 'node:assert/strict';
import { createPrivateKey, sign as rawSign } from 'node:crypto';
import test from 'node:test';
import { agreementBytes, allocation, generateIdentity, newId, quote, sign } from '../client.mjs';
import { parseJSON, verify } from '../verify.mjs';

const provider = newId();
const ledger = newId();
const space = newId();
const agreement = newId() + newId();
const identity = await generateIdentity();
const buyer = identity.address;
const seller = (await generateIdentity()).address;
const arbitrator = (await generateIdentity()).address;
const price = {
  amount: 10000, currency: 'USD', plan: 'standard', escrowBps: 5000,
  platformBps: 5000, payment: 'bank', payout: 'bank',
};
const offer = { op: 'offer', space, base: 0, terms: 'Translate two pages.', files: [], ...price };
const basis = { space, agreement, case: 11 };
const reason = 'The last paragraph is missing.';
const challenge = { op: 'challenge', space, agreement, base: 0, delivery: 10, reason, evidence: [9, 7] };
const mediate = { op: 'mediate', ...basis, sellerBps: 6000, reason, evidence: [7, 9] };
const respond = { op: 'respond', ...basis, proposal: 13, agree: false, reason };
const deposit = { op: 'deposit', ...basis, proposal: 13, payer: buyer, amount: 100, currency: 'USD' };
const ruling = { op: 'rule', ...basis, proposal: 13, sellerBps: 6000, reason, evidence: [7, 9, 10] };
const execute = {
  op: 'execute', ...basis, decision: 20, sellerBps: 6000, currency: 'USD',
  buyer, seller, buyerReturn: 4120, sellerReturn: 5940,
};
const invalid = { code: 'INVALID' };
const request = action => sign(identity, provider, action);
const reverse = value => Object.fromEntries(Object.entries(value).reverse());

test('the arbitrator and the 3.3 domain bind this agreement without changing 3.2', () => {
  const base = { provider, ledger, buyer, seller, seq: 4, action: offer };
  const bytes = agreementBytes(reverse({ ...base, arbitrator, action: reverse(offer) }));
  const body = { provider, ledger, buyer, seller, arbitrator, seq: 4, action: offer, quote: quote(offer) };
  assert.ok(Buffer.from('envoywork.trade.3.3.agreement\n' + JSON.stringify(body)).equals(bytes));
  assert.notDeepEqual(bytes, agreementBytes(base));
  assert.notDeepEqual(bytes, agreementBytes({ ...base, arbitrator: 'trade1_' + 'A'.repeat(43) }));
  for (const other of [null, undefined, buyer, seller, newId()]) {
    assert.throws(() => agreementBytes({ ...base, arbitrator: other }), invalid);
  }
});

test('3.3 signs every new field in a stable order under the original action domain', async () => {
  const key = createPrivateKey({ key: Buffer.from(identity.privateKey, 'base64url'), type: 'pkcs8', format: 'der' });
  for (const action of [
    { op: 'create', title: 'Two pages', role: 'seller', rules: 'trade-3.3' },
    { op: 'request', space, creator: seller, rules: 'trade-3.3' },
    challenge, { op: 'retract', ...basis }, { op: 'answer', ...basis, reason, evidence: [] },
    mediate, respond, deposit, ruling, execute,
  ]) {
    const { signature, ...body } = await request(reverse(action));
    const bytes = Buffer.from('envoywork.trade.3.1.action\n' + JSON.stringify({ ...body, action }));
    assert.ok(rawSign(null, bytes, key).toString('base64url') === signature);
    const packet = parseJSON(JSON.stringify({ ...body, action: reverse(action), signature }));
    assert.deepEqual(verify(packet, provider).action, action);
    await assert.rejects(request({ ...action, extra: true }), invalid);
    for (const field of Object.keys(action)) {
      const partial = { ...action };
      delete partial[field];
      await assert.rejects(request(partial), invalid);
    }
  }
});

test('only an explicit positive cancellation sequence is signed as the last execute field', async () => {
  const action = { ...execute, decline: 21 };
  const packet = await request(reverse(action));
  assert.equal(JSON.stringify(verify(packet, provider).action), JSON.stringify(action));
  for (const replacement of [execute, { ...action, decline: 22 }]) {
    assert.throws(() => verify({ ...packet, action: replacement }, provider), invalid);
  }
  const plain = await request(execute);
  assert.throws(() => verify({ ...plain, action }, provider), invalid);
  for (const decline of [null, undefined, -1, 0, -0, '21', 1.5, 2 ** 53]) {
    await assert.rejects(request({ ...execute, decline }), invalid);
  }
  await assert.rejects(request({ ...ruling, decline: 21 }), invalid);
});

test('a signer snapshots ordered evidence and never sends the signing key as a reason', async () => {
  const action = structuredClone(challenge);
  const signed = request(action);
  action.evidence.reverse();
  const packet = await signed;
  const verified = verify(packet, provider);
  assert.deepEqual(verified.action.evidence, [9, 7]);
  verified.action.evidence.pop();
  assert.deepEqual(packet.action.evidence, [9, 7]);
  assert.throws(() => verify({ ...packet, action }, provider), invalid);
  const evidence = Array.from({ length: 12 }, (_, i) => i + 1);
  assert.ok(await request({ ...mediate, evidence, reason: 'é'.repeat(1024) }));
  const accessor = Object.defineProperty([7], 0, { get() { throw new Error('unexpected read'); } });
  for (const refs of [[0], [1, 1], [-0], [1.5], [2 ** 53], [null], Array(1), accessor,
    Object.assign([7], { extra: 1 }), [...evidence, 13]]) {
    await assert.rejects(request({ ...challenge, evidence: refs }), invalid);
  }
  for (const action of [
    { ...challenge, base: -1 }, { ...challenge, delivery: -0 }, { ...mediate, evidence: [] },
    { ...ruling, evidence: [] }, { ...ruling, sellerBps: 10001 }, { ...mediate, sellerBps: -0 },
    { ...respond, case: 0 }, { ...respond, agree: 1 }, { ...respond, reason: ' \n' },
    { ...respond, reason: 'é'.repeat(1024) + 'x' }, { ...deposit, amount: 99 }, { ...deposit, payer: newId() },
    { ...execute, buyerReturn: -1 }, { ...execute, sellerReturn: 0.5 }, { ...execute, decision: 0 },
  ]) await assert.rejects(request(action), invalid);
  await assert.rejects(request({ ...respond, reason: identity.privateKey }), { code: 'DENIED' });
});

test('mediation, contested costs, one advance and extreme shares conserve every minor unit', () => {
  const common = {
    buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
    keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
  };
  assert.deepEqual(allocation(price, 6000, 0, 0, false), {
    ...common, buyerCost: 0, sellerCost: 0, buyerReturn: 4080, sellerReturn: 5880,
  });
  assert.deepEqual(allocation(offer, 6000, 100, 100, true), {
    ...common, buyerCost: 60, sellerCost: 40, buyerReturn: 4120, sellerReturn: 5940,
  });
  const round = (amount, bps) => Number((BigInt(amount) * BigInt(bps) + 5000n) / 10000n);
  for (const input of [
    price, { ...price, amount: 1, escrowBps: 10000, platformBps: 10000 },
    { ...price, amount: 12375, currency: 'EUR', payment: 'card', payout: 'fast', platformBps: 7525 },
    { ...price, amount: 1e9, currency: 'CNY', plan: 'flat', payment: 'card', payout: 'fast' },
  ]) {
    const q = quote(input);
    for (const bps of [0, 1, 50, 3333, 5000, 9950, 9999, 10000]) {
      for (const [b, s, formal] of [[0, 0, false], [100, 0, false], [0, 100, false], [100, 100, true]]) {
        const a = allocation(input, bps, b, s, formal);
        const kept = [a.keptEscrow, a.keptPlatform, a.keptPayment, a.keptPayout];
        assert.deepEqual(kept, [q.escrowFee, q.platformFee, q.paymentFee, q.payoutFee].map(n => round(n, bps)));
        assert.equal(a.buyerPrincipal + a.sellerPrincipal, input.amount);
        assert.equal(a.sellerPrincipal, round(input.amount, bps));
        assert.equal(a.sellerPayout, round(q.sellerNet, bps));
        assert.equal(a.buyerCost, formal ? round(100, bps) : 0);
        assert.equal(a.buyerCost + a.sellerCost, formal ? 100 : 0);
        assert.ok(Object.values(a).every(value => Number.isSafeInteger(value) && value >= 0));
        assert.equal(a.buyerReturn + a.sellerReturn + kept.reduce((x, y) => x + y) + a.buyerCost + a.sellerCost,
          q.buyerTotal + b + s);
      }
    }
  }
  for (const args of [[0, 0, 100, true], [0, 100, 0, true], [0, 0, 0, 1], [0, 100, 90, false],
    [10001, 0, 0, false], [-0, 0, 0, false], [0, -0, 100, false], [0, 0, '100', false]]) {
    assert.throws(() => allocation(price, ...args), invalid);
  }
});
