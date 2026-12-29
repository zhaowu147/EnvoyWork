import assert from 'node:assert/strict';
import { createHash, createPrivateKey, sign as rawSign } from 'node:crypto';
import test from 'node:test';
import { agreementBytes, digest, generateIdentity, newId, quote, sign } from '../client.mjs';
import { parseJSON, verify } from '../verify.mjs';

const invalid = { code: 'INVALID', message: 'INVALID' };
const provider = 'a'.repeat(32);
const ledger = 'b'.repeat(32);
const space = 'c'.repeat(32);
const file = { file: 'd'.repeat(32), version: 2, digest: 'e'.repeat(64) };
const price = {
  amount: 12375, currency: 'EUR', plan: 'standard', escrowBps: 3333,
  platformBps: 7525, payment: 'card', payout: 'fast',
};
const breakdown = {
  escrowFee: 248, platformFee: 200, paymentFee: 124, payoutFee: 62,
  buyerEscrow: 83, buyerPlatform: 151, buyerTotal: 12733, sellerNet: 12099,
};
const offer = {
  op: 'offer', space, base: 0, terms: 'One revision.\nKeep the source.', files: [file], ...price,
};
const buyer = 'trade1_' + 'A'.repeat(43);
const seller = 'trade1_' + 'B'.repeat(42) + 'A';
const input = { provider, ledger, buyer, seller, seq: 7, action: offer };
const agreement = '145f04af36a73c8b9dfed23fb398ff0663ba4841b2879ca919c99181b0204656';
const deliver = { op: 'deliver', space, agreement, base: 0, note: '', files: [file] };
const at = 1_800_000_000_000;
const identity = await generateIdentity();
const privateKey = createPrivateKey({
  key: Buffer.from(identity.privateKey, 'base64url'), type: 'pkcs8', format: 'der',
});
const request = action => sign(identity, provider, action, { at });
const reverse = object => Object.fromEntries(Object.entries(object).reverse());

test('integer quotes use independent fee shares, half-up rounding and exact buyer/seller balance', () => {
  assert.deepEqual(quote(offer), breakdown);
  assert.deepEqual(quote({
    amount: 100000, currency: 'USD', plan: 'standard', escrowBps: 5000,
    platformBps: 5000, payment: 'bank', payout: 'bank',
  }), {
    escrowFee: 2000, platformFee: 200, paymentFee: 0, payoutFee: 0,
    buyerEscrow: 1000, buyerPlatform: 100, buyerTotal: 101100, sellerNet: 98900,
  });
  const percent = (n, rate) => Number((BigInt(n) * BigInt(rate) + 5000n) / 10000n);
  for (const amount of [1001, 1025, 1050, 1100, 999999999, 1000000000]) {
    for (const share of [0, 1, 5000, 7525, 9999, 10000]) {
      for (const plan of ['flat', 'standard']) {
        const q = quote({ ...price, amount, plan, currency: 'CNY', escrowBps: share, platformBps: 10000 - share });
        const escrow = plan === 'flat' ? 500 : percent(amount, 200);
        assert.equal(q.escrowFee, escrow);
        assert.equal(q.buyerEscrow, percent(escrow, share));
        assert.equal(q.buyerPlatform, percent(200, 10000 - share));
        assert.equal(q.paymentFee, percent(amount, 100));
        assert.equal(q.payoutFee, percent(amount, 50));
        assert.equal(q.buyerTotal - q.sellerNet, escrow + 200 + q.paymentFee + q.payoutFee);
      }
    }
  }
  assert.equal(quote({ ...price, amount: 1, escrowBps: 10000, platformBps: 10000 }).sellerNet, 1);
  assert.equal(quote({ ...price, amount: 1e9, escrowBps: 10000, platformBps: 10000 }).buyerTotal, 1030000200);
});

test('invalid prices, unsafe numbers and zero seller net never produce a quote', () => {
  for (const changes of [
    { amount: 0 }, { amount: 1e9 + 1 }, { amount: '1' }, { amount: 1.2 }, { amount: 2 ** 53 },
    { amount: NaN }, { amount: Infinity }, { currency: 'usd' }, { payment: 'wire' },
    { payout: null }, { plan: 'other' }, { platformBps: undefined }, { escrowBps: -0 },
    { escrowBps: 10001 }, { platformBps: -1 }, { platformBps: 7.5 },
    { amount: 700, plan: 'flat', escrowBps: 0, platformBps: 0, payout: 'bank' },
  ]) {
    assert.throws(() => quote({ ...price, ...changes }), invalid);
    assert.throws(() => agreementBytes({ ...input, action: { ...offer, ...changes } }), invalid);
  }
  for (const value of [null, undefined, [], {}, Object.create(price)]) {
    assert.throws(() => quote(value), invalid);
  }
});

test('agreement bytes pin every term, ordered revision, quote, owner, provider, ledger and event', async () => {
  const reversed = reverse({ ...input, action: reverse({ ...offer, files: [reverse(file)] }) });
  const expected = Buffer.from('envoywork.trade.3.2.agreement\n' + JSON.stringify({ ...input, quote: breakdown }));
  assert.equal(expected.length, 781);
  assert.ok(expected.equals(agreementBytes(reversed)));
  assert.equal(await digest(agreementBytes(input)), agreement);
  assert.equal(createHash('sha256').update(expected).digest('hex'), agreement);

  for (const patch of [
    { provider: newId() }, { ledger: newId() }, { buyer: seller, seller: buyer }, { seq: 8 },
    ...[{ ...price, escrowBps: 3334 }, { terms: offer.terms + ' ' }, { base: 1 },
      { files: [{ ...file, version: 1 }] }, { space: newId() }].map(change => ({ action: { ...offer, ...change } })),
  ]) assert.notEqual(await digest(agreementBytes({ ...input, ...patch })), agreement);
  for (const patch of [{ seq: 0 }, { ledger: false }, { buyer: seller }, { action: deliver }, { quote: breakdown }]) {
    assert.throws(() => agreementBytes({ ...input, ...patch }), invalid);
  }
});

test('both transports retain the 3.1 signing domain and exact canonical key order on new actions', async () => {
  const rules = 'trade-3.2';
  const payment = { amount: breakdown.buyerTotal, currency: price.currency, payee: seller };
  const actions = [
    { op: 'create', title: 'Portfolio', role: 'seller', rules },
    { op: 'request', space, creator: seller, rules },
    { op: 'deal', space }, offer, { op: 'approve', space, agreement },
    { op: 'fund', space, agreement, ...payment }, deliver,
    { op: 'accept', space, agreement, delivery: 14 },
    { op: 'release', space, agreement, delivery: 14, ...payment, amount: breakdown.sellerNet },
    ...['pause', 'resume', 'cancel'].map(op => ({ op, space, agreement })),
    { op: 'withdraw', space, agreement, request: 15 },
    { op: 'refund', space, agreement, request: 15, ...payment, payee: buyer },
    { op: 'reconcile', space, target: newId() },
  ];
  for (const action of actions) {
    const packet = await request(reverse(action.files ? { ...action, files: [reverse(file)] } : action));
    const { signature, ...body } = packet;
    const bytes = Buffer.from('envoywork.trade.3.1.action\n' + JSON.stringify({ ...body, action }));
    assert.ok(rawSign(null, bytes, privateKey).toString('base64url') === signature);
    const http = parseJSON(JSON.stringify(packet));
    const mcp = parseJSON(JSON.stringify({ arguments: { packet: reverse(packet) } })).arguments.packet;
    for (const parsed of [http, mcp]) assert.deepEqual(verify(parsed, provider, at).action, action);
    await assert.rejects(request({ ...action, extra: true }), invalid);
    for (const key of Object.keys(action)) {
      const wrong = { ...action };
      delete wrong[key];
      await assert.rejects(request(wrong), invalid);
    }
  }
});

test('nested revisions are copied before signing, ordered, exact, and checked again by the verifier', async () => {
  const files = Array.from({ length: 12 }, (_, i) => ({ ...file, file: i.toString(16).padStart(32, '0') }));
  const action = { ...offer, terms: '', files: structuredClone(files) };
  const signed = request(action);
  action.files[0].version++;
  action.files.pop();
  const packet = await signed;
  assert.deepEqual(packet.action.files, files);
  const copy = verify(packet, provider, at);
  copy.action.files[0].version++;
  assert.deepEqual(packet.action.files, files);
  for (const changed of [
    files.toReversed(), copy.action.files, new Proxy(files, {}),
    [new Proxy(files[0], {}), ...files.slice(1)],
  ]) assert.throws(() => verify({ ...packet, action: { ...packet.action, files: changed } }, provider, at), invalid);
  const accessor = Object.defineProperty([file], 0, { get() { throw new Error('unexpected access'); } });
  for (const bad of [
    [...files, file], [file, { ...file, version: 3 }], [null], Array(1), accessor,
    Object.assign([file], { hidden: true }), 'not an array', [{ ...file, key: '' }],
    [{ ...file, digest: file.digest.toUpperCase() }], [{ ...file, version: 0 }], [{ ...file, file: '' }],
  ]) await assert.rejects(request({ ...deliver, files: bad }), invalid);
  const wrong = { ...offer, files: [file, file] };
  const { signature, ...body } = packet;
  body.action = wrong;
  const bytes = Buffer.from('envoywork.trade.3.1.action\n' + JSON.stringify(body));
  const independent = rawSign(null, bytes, privateKey).toString('base64url');
  assert.throws(() => verify({ ...body, signature: independent }, provider, at), invalid);
});

test('offers and deliveries require text or files and never sign an accidental local key paste', async () => {
  for (const [action, name] of [[offer, 'terms'], [deliver, 'note']]) {
    const text = 'é'.repeat(4096);
    const packet = await request({ ...action, files: [], [name]: text });
    assert.equal(verify(packet, provider, at).action[name], text);
    assert.ok(await request({ ...action, [name]: '' }));
    for (const value of ['', ' \n\t', text + 'a', '\ud800', null]) {
      await assert.rejects(request({ ...action, [name]: value, files: [] }), invalid);
    }
    await assert.rejects(request({ ...action, [name]: identity.privateKey }), { code: 'DENIED' });
  }
  for (const action of [
    { ...deliver, base: -0 }, { ...deliver, agreement: 'F'.repeat(64) },
    { op: 'accept', space, agreement, delivery: 0 },
    { op: 'withdraw', space, agreement, request: 1.5 },
    { op: 'reconcile', space, target: agreement },
    { op: 'fund', space, agreement, amount: 1, currency: 'USD', payee: space },
    { op: 'fund', space, agreement, amount: 0, currency: 'USD', payee: seller },
  ]) await assert.rejects(request(action), invalid);
});
