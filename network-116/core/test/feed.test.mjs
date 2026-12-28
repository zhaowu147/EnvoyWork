import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { feedItem, feedKey, parseFeedRequest, signFeed, verifyFeed } from '../feed.mjs';

const at = 1800000000000;
const max = Number.MAX_SAFE_INTEGER;
const random = () => randomBytes(16).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const operator = createOwner();
const author = createOwner();
const other = createOwner();
const pair = pairId('https://a.invalid', 'https://b.invalid');
const pin = { node: 'https://w.invalid', pair, stamp: random(), key: operator.owner };
const request = { pair, stamp: pin.stamp, nonce: random(), mode: 'delta', after: 0, base: 0 };
const empty = { base: 0, tip: 0, next: 0, more: false, reset: false, items: [] };
const bad = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const badInput = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const id = 'post';
function publish(changes = {}) {
  return toHead(signPost({
    action: 'publish', owner: author.owner, pair, id, version: 1, text: 'synthetic',
    keywords: ['sample'], audience: 'public', expiresAt: at + 5000, contact: false, ...changes,
  }, author.privateKey));
}
const first = publish();
const withdrawal = toHead(signPost({
  action: 'withdraw', owner: author.owner, pair, id, version: 2,
}, author.privateKey));
const confirmed = feedItem(1, 'confirmed', first);
const page = { ...empty, tip: 1, next: 1, items: [confirmed] };
const item = seq => ({ ...confirmed, seq, token: hash(String(seq)) });
const range = (start, count) => Array.from({ length: count }, (_, i) => item(start + i));

// Deliberately independent ordering and signing. Malformed pages are tested
// with valid Ed25519 signatures as well as through the normal issuer.
function canonical(input) {
  if (Array.isArray(input)) return input.map(canonical);
  if (!input || typeof input !== 'object') return input;
  return Object.fromEntries(Object.keys(input).sort().map(k => [k, canonical(input[k])]));
}
const domain = 'envoywork.discovery.116.feed\n';
const bytes = body => Buffer.from(domain + JSON.stringify(canonical(body)));
function issue(body) {
  return { body, signature: sign(null, bytes(body), operator.privateKey).toString('base64url') };
}
function roundtrip(sent, data) {
  const signed = signFeed(pin, operator.privateKey, sent, data, at);
  const verified = verifyFeed(pin, sent, signed, at);
  assert.ok(same(verified, signed.body));
  return verified;
}
function rejectPage(sent, data) {
  assert.throws(() => signFeed(pin, operator.privateKey, sent, data, at), bad);
  const body = { ...pin, ...sent, ...data, at, until: at + 30000, v: 8 };
  assert.throws(() => verifyFeed(pin, sent, issue(body), at), bad);
}

test('only verified pair heads yield the specified opaque fields, with no author identity in the item', () => {
  assert.ok(feedKey(operator.privateKey) === operator.owner);
  for (const key of [createPublicKey(operator.privateKey), null, {}, generateKeyPairSync('x25519').privateKey]) {
    assert.throws(() => feedKey(key), bad);
  }
  const token = hash(JSON.stringify([pair, author.owner, id]));
  assert.ok(same(confirmed, {
    seq: 1, kind: 'confirmed', token, fingerprint: hash(first.signature), expiresAt: first.expiresAt,
  }));
  for (const kind of ['pending', 'conflict', 'expired', 'withdrawn']) {
    const row = feedItem(2, kind, kind === 'withdrawn' ? withdrawal : first);
    assert.ok(same(row, { seq: 2, token, kind, fingerprint: null, expiresAt: null }));
  }
  const updated = feedItem(3, 'confirmed', publish({ version: 2, expiresAt: null }));
  assert.ok(updated.token === token && updated.fingerprint !== confirmed.fingerprint && updated.expiresAt === null);
  assert.ok(feedItem(1, 'pending', publish({ pair: pairId(pin.node, 'https://a.invalid') })).token !== token);
  assert.ok(feedItem(1, 'pending', publish({ id: 'other' })).token !== token);
  for (const args of [
    [0, 'pending', first], [1, 'withdrawn', first], [1, 'confirmed', withdrawal],
    [1, 'expired', publish({ expiresAt: null })], [1, 'other', first],
    [1, 'pending', { ...first, id: 'forged' }], [1, 'conflict', { ...first, version: 2 }],
  ]) assert.throws(() => feedItem(...args), bad);
});

test('strict cursor, challenge and copied requests; validation never invokes caller accessors', () => {
  const snapshot = { mode: 'snapshot' };
  for (const change of [{}, { after: max }, snapshot, { ...snapshot, after: 1, base: 2 }]) {
    const input = { ...request, ...change };
    const result = parseFeedRequest(input);
    assert.ok(same(result, input) && result !== input);
  }
  for (const change of [
    { after: -0 }, { after: -1 }, { after: 0.1 }, { after: max + 1 }, { base: 1 },
    { mode: 'other' }, { ...snapshot, after: 1 }, { ...snapshot, base: 1 },
    { ...snapshot, after: 5, base: 5 }, { nonce: random() + '=' }, { stamp: 'A'.repeat(21) + 'B' },
    { pair: 'A'.repeat(42) + 'B' }, { node: pin.node }, { [Symbol('extra')]: true },
  ]) assert.throws(() => parseFeedRequest({ ...request, ...change }), badInput);
  let touched = 0;
  const trap = { enumerable: true, get() { touched++; return 0; } };
  const accessor = Object.defineProperty({ ...request }, 'after', trap);
  const proxy = new Proxy(request, { ownKeys() { touched++; return []; } });
  for (const value of [accessor, proxy, Object.create(request), null, {}, []]) {
    assert.throws(() => parseFeedRequest(value), badInput);
  }
  for (const items of [new Array(1), Object.defineProperty([], 0, trap),
    new Proxy([confirmed], { get() { touched++; } }), Object.assign([confirmed], { extra: 1 })]) {
    assert.throws(() => signFeed(pin, operator.privateKey, request, { ...page, items }, at), bad);
  }
  assert.equal(touched, 0);
});

test('independent canonical bytes, domain, copied values and every context field bind the page', () => {
  const input = structuredClone(page);
  const signed = signFeed(pin, operator.privateKey, request, input, at);
  const { body, signature } = signed;
  assert.ok(verify(null, bytes(body), createPublicKey(operator.privateKey), Buffer.from(signature, 'base64url')));
  assert.ok(JSON.stringify(body) === JSON.stringify(canonical(body)));
  const reversed = Object.fromEntries(Object.entries(body).reverse());
  reversed.items = [Object.fromEntries(Object.entries(confirmed).reverse())];
  const verified = verifyFeed(pin, request, { body: reversed, signature }, at);
  input.items[0].seq = 2;
  verified.items.pop();
  assert.ok(same(body.items, page.items));
  const wrongDomain = Buffer.from('envoywork.discovery.116.pair\n' + JSON.stringify(body));
  const wrongSignature = sign(null, wrongDomain, operator.privateKey).toString('base64url');
  assert.throws(() => verifyFeed(pin, request, { body, signature: wrongSignature }, at), bad);
  assert.throws(() => signFeed(pin, other.privateKey, request, page, at), bad);
  for (const change of [
    { node: 'https://other.invalid' }, { stamp: random() }, { pair: hash('other') },
    { key: other.owner }, { nonce: random() }, { after: -0 }, { mode: 'snapshot' },
    { v: 9 }, { extra: true }, { until: body.until + 1 },
  ]) assert.throws(() => verifyFeed(pin, request, issue({ ...body, ...change }), at), bad);
  for (const change of [{ node: pin.node + '/' }, { key: other.owner }, { pair: hash('other') },
    { stamp: random() }, { extra: 'unused' }]) {
    assert.throws(() => verifyFeed({ ...pin, ...change }, request, signed, at), bad);
  }
  for (const change of [{ nonce: random() }, { after: 1 }, { mode: 'snapshot' }, { stamp: random() }]) {
    assert.throws(() => verifyFeed(pin, { ...request, ...change }, signed, at), bad);
  }
  for (const change of [{ signature: signature + '=' }, { extra: 1 },
    { body: { ...body, items: [{ ...confirmed, fingerprint: hash('edited') }] } }]) {
    assert.throws(() => verifyFeed(pin, request, { ...signed, ...change }, at), bad);
  }
});

test('page time is independent of a retained item expiry and cannot overflow or extend', () => {
  const signed = signFeed(pin, operator.privateKey, request, page, at);
  for (const now of [at - 2000, at, at + 29999]) {
    assert.equal(verifyFeed(pin, request, signed, now).items[0].expiresAt, at + 5000);
  }
  for (const now of [at - 2001, at + 30000, at + 30001, NaN, at + 0.5]) {
    assert.throws(() => verifyFeed(pin, request, signed, now), bad);
  }
  for (const time of [max - 29999, at + 0.5, Infinity, 0]) {
    assert.throws(() => signFeed(pin, operator.privateKey, request, page, time), bad);
  }
});

test('delta requires every sequence, permits multiple transitions and never passes a withdrawal', () => {
  const firstPage = { ...page, tip: 33, items: range(1, 32), next: 32, more: true };
  roundtrip(request, firstPage);
  roundtrip({ ...request, after: 32 }, { ...page, tip: 33, items: [item(33)], next: 33 });
  roundtrip({ ...request, after: max }, { ...empty, tip: max, next: max });
  for (const change of [
    { items: range(1, 31), next: 31 }, { items: range(1, 33), next: 33 }, { next: 31 },
    { items: range(2, 32) }, { items: range(1, 32).toReversed() }, { more: false },
    { items: range(1, 32).with(17, item(19)) }, { items: [] }, { more: 1 }, { reset: null },
  ]) rejectPage(request, { ...firstPage, ...change });
  rejectPage({ ...request, after: 1 }, empty);
  const end = feedItem(2, 'withdrawn', withdrawal);
  roundtrip(request, { ...page, tip: 2, next: 2, items: [confirmed, end] });
  rejectPage(request, { ...page, tip: 3, next: 3, items: [confirmed, end, { ...confirmed, seq: 3 }] });
  for (const change of [
    { seq: -0 }, { token: 'invalid' }, { fingerprint: null }, { kind: 'pending' }, { expiresAt: 0 },
    { kind: 'unknown' }, { signature: first.signature }, { kind: 'conflict', fingerprint: null },
  ]) rejectPage(request, { ...page, items: [{ ...confirmed, ...change }] });
});

test('snapshot fixes the first tip, allows holes and only advances past moved rows at the end', () => {
  const start = { ...request, mode: 'snapshot' };
  const firstPage = { ...page, base: 100, tip: 100, items: range(4, 32), next: 35, more: true };
  roundtrip(start, firstPage);
  roundtrip(start, empty);
  const next = { ...start, base: 100, after: 35, nonce: random() };
  const final = { ...page, base: 100, tip: 101, next: 100, items: [item(64), item(98)] };
  roundtrip(next, final);
  roundtrip(next, { ...final, items: [] });
  roundtrip(next, { ...final, tip: 100, items: [item(100)] });
  for (const change of [
    { next: 36 }, { base: 90 }, { tip: 101 }, { more: false }, { items: range(5, 31) },
  ]) rejectPage(start, { ...firstPage, ...change });
  for (const change of [
    { base: 101 }, { tip: 99 }, { tip: 100 }, { items: [item(35)] }, { items: [item(101)] },
    { items: [item(64), { ...item(98), token: item(64).token }] }, { next: 98 }, { more: true },
  ]) rejectPage(next, { ...final, ...change });
});

test('retention boundary uses delta after but snapshot base; a reset cannot skip progress', () => {
  roundtrip(request, { ...empty, tip: 65536, next: 32, items: range(1, 32), more: true });
  const reset = { ...empty, tip: 65537, reset: true };
  roundtrip(request, reset);
  rejectPage(request, { ...reset, tip: 65536 });
  rejectPage(request, { ...reset, next: 65537 });
  rejectPage(request, { ...reset, items: [item(1)] });
  rejectPage(request, { ...reset, more: true });
  const cursor = { ...request, mode: 'snapshot', base: 1000, after: 20 };
  const last = { ...empty, base: 1000, next: 1000, tip: 66536 };
  roundtrip(cursor, last);
  roundtrip(cursor, { ...last, tip: 66537, next: 20, reset: true });
  rejectPage(cursor, { ...last, tip: 66537 });
});
