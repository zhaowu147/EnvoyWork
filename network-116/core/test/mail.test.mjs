import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  createOwner, pairId, signPost, verifyPost, toHead, verifyHead, POST_SCHEMA, PAIR_POST_SCHEMA,
} from '../index.mjs';
import {
  mailId, hashMail, checkRoute, checkPacket, checkMail, createEncryptionKey,
  signControl, verifyControl, signReceipt, verifyReceipt,
} from '../mail.mjs';

const input = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const same = (left, right) => assert.ok(isDeepStrictEqual(left, right));
const node = 'http://127.0.0.2:4321';
const peer = 'http://[::1]:4322';
const site = createOwner();
const alternate = createOwner();
const reader = createOwner();
const author = createOwner();
const box = reader.owner;
const key = site.owner;
const { x } = createEncryptionKey();
const route = { v: 1, box, x, until: 1, sites: [{ node, key }] };
const pairRoute = { ...route, sites: [...route.sites, { node: peer, key: alternate.owner }] };
const pair = pairId(node, peer);
const at = 10;
const mid = mailId();
const packet = { box, mid, at, enc: x, ct: Buffer.alloc(17).toString('base64url') };
const digest = hashMail(packet);
const fields = { box, key, at, nonce: mailId() };
const ack = { ...fields, action: 'ack', mid, digest };
const getter = { enumerable: true, get() { assert.fail('accessor was called'); } };

function rawVerify(signed, domain, signer) {
  const bytes = Buffer.from('envoywork.mail.116.' + domain + '\n' + JSON.stringify(signed.body));
  const sig = Buffer.from(signed.signature, 'base64url');
  return verify(null, bytes, createPublicKey(signer.privateKey), sig);
}

test('IDs use 16 random bytes and hashMail sorts recursively, including numeric names', () => {
  const ids = new Set(Array.from({ length: 128 }, mailId));
  assert.equal(ids.size, 128);
  for (const id of ids) {
    const bytes = Buffer.from(id, 'base64url');
    assert.equal(bytes.length, 16);
    assert.ok(bytes.toString('base64url') === id);
  }
  const value = { z: [{ 2: true, 10: false }, '🚃', null], a: { '𐀀': 2, '\ue000': 3 } };
  const canonical = '{"a":{"𐀀":2,"\ue000":3},"z":[{"10":false,"2":true},"🚃",null]}';
  assert.ok(hashMail(value) === createHash('sha256').update(canonical).digest('base64url'));
  assert.ok(hashMail({ a: 1, b: 2 }) === hashMail({ b: 2, a: 1 }));
  assert.ok(hashMail(['a', 'b']) !== hashMail(['b', 'a']));
  assert.ok(hashMail(['é']) !== hashMail(['e\u0301']));
});

test('canonical JSON rejects hidden data, accessors, proxies, excessive size, depth and non-JSON', () => {
  const cycle = {};
  cycle.next = cycle;
  for (const value of [
    cycle, Object.defineProperty({}, 'field', getter), new Proxy({}, {}), new Array(2),
    { [Symbol('extra')]: 2 }, new Date(), { b: 1n }, { c: undefined }, [Infinity], [NaN],
    { ['\ud800']: 'value' }, ['\udfff'], [() => false], Object.assign([1], { extra: 1 }),
    { body: 'x'.repeat(512 * 1024) }, Array(8200).fill(1), Array(18).fill(0).reduce(a => [a], 1),
  ]) assert.throws(() => hashMail(value), input);
});

test('routes have one or two distinct canonical sites and independent box and service keys', () => {
  const original = structuredClone(pairRoute);
  const checked = checkRoute(original);
  same(checked, pairRoute);
  assert.deepEqual(Object.keys(checked), ['box', 'sites', 'until', 'v', 'x']);
  assert.deepEqual(Object.keys(checked.sites[0]), ['key', 'node']);
  original.sites.reverse();
  same(checked, pairRoute);
  for (const badNode of [node + '/', 'https://example.test:443', 'http://example.test', 'https://a@host.test',
    'https://host.test/path', 'https://site.test:0', 'http://127.1:1234', 'https://HOST.TEST']) {
    assert.throws(() => checkRoute({ ...route, sites: [{ node: badNode, key }] }), input);
  }
  const sparse = new Array(1);
  const active = Object.defineProperty([{ node, key }], '0', getter);
  for (const change of [
    { v: 2 }, { box: x }, { x: x + '=' }, { until: 0 }, { until: 1.5 }, { extra: 1 },
    { sites: [] }, { sites: sparse }, { sites: active }, { sites: new Proxy([], {}) },
    { sites: [{ node, key: box }] }, { sites: [{ node, key, extra: true }] },
    { sites: [{ node, key }, { node: peer, key }] }, { sites: [{ node, key }, { node, key: alternate.owner }] },
    { sites: [...pairRoute.sites, { node: 'https://site.test', key: author.owner }] },
  ]) assert.throws(() => checkRoute({ ...route, ...change }), input);
});

test('both post domains bind contact, retaining old false forms and historical expiry', () => {
  const post = {
    owner: author.owner, id: 'n', version: 1, action: 'publish', audience: 'public',
    text: 'T', keywords: [], contact: route, expiresAt: null,
  };
  for (const schema of [POST_SCHEMA, PAIR_POST_SCHEMA]) {
    const contact = schema.properties.body.oneOf[0].properties.contact;
    assert.equal(contact.oneOf[0].const, false);
    assert.equal(contact.oneOf[1].additionalProperties, false);
    assert.equal(contact.oneOf[1].properties.sites.items.additionalProperties, false);
    assert.equal(contact.oneOf[1].properties.sites.maxItems, schema === POST_SCHEMA ? 1 : 2);
  }
  for (const source of [post, { ...post, pair }, { ...post, pair, contact: pairRoute }]) {
    const body = structuredClone(source);
    const signed = signPost(body, author.privateKey);
    body.contact.sites[0].key = author.owner;
    same(verifyPost(signed), source);
    const copy = verifyPost(signed);
    copy.contact.sites.pop();
    same(verifyPost(signed), source);
    const reordered = { ...source, contact: Object.fromEntries(Object.entries(source.contact).reverse()) };
    same(verifyPost({ ...signed, body: reordered }), source);
    for (const contact of [false, { ...source.contact, until: 2 }, { ...source.contact, x: createEncryptionKey().x },
      { ...source.contact, box: alternate.owner }, { ...source.contact, sites: [{ node, key: author.owner }] }]) {
      assert.throws(() => verifyPost({ ...signed, body: { ...source, contact } }), invalid);
    }
    if (source.pair) {
      const head = toHead(signed);
      same(verifyHead(head), head);
      assert.ok(head.digest === hashMail(source));
      assert.equal(Object.hasOwn(head, 'contact'), false);
    }
    const old = signPost({ ...source, contact: false }, author.privateKey);
    assert.equal(verifyPost(old).contact, false);
  }
  const dual = signPost({ ...post, pair, contact: pairRoute }, author.privateKey);
  dual.body.contact.sites.reverse();
  assert.throws(() => verifyPost(dual), invalid);
  for (const change of [
    { contact: pairRoute }, { contact: { ...route, box: author.owner } },
    { contact: pairRoute, pair: pairId(node, 'https://site.test') },
  ]) assert.throws(() => signPost({ ...post, ...change }, author.privateKey), invalid);
});

test('the four box controls sign exact action-specific fields and pin the service identity', () => {
  const actions = [
    { ...fields, action: 'reserve', x, until: 1 }, { ...fields, action: 'pull' },
    ack, { ...ack, action: 'discard' },
  ];
  for (const body of actions) {
    const signed = signControl(body, reader.privateKey);
    same(verifyControl(signed), body);
    same(checkMail(signed), signed);
    assert.ok(rawVerify(signed, 'control', reader));
    assert.ok(!rawVerify(signed, 'receipt', reader));
    assert.throws(() => signControl(body, author.privateKey), invalid);
    for (const change of [{ key: alternate.owner }, { at: at + 1 }, { nonce: mailId() }, { box: author.owner }]) {
      assert.throws(() => checkMail({ ...signed, body: { ...body, ...change } }), invalid);
    }
    for (const k of Object.keys(body)) {
      const partial = { ...body };
      delete partial[k];
      assert.throws(() => signControl(partial, reader.privateKey), invalid);
    }
  }
  const signed = signControl(ack, reader.privateKey);
  for (const change of [{ mid: mailId() }, { digest: hashMail({}) }, { action: 'discard' }]) {
    assert.throws(() => verifyControl({ ...signed, body: { ...ack, ...change } }), invalid);
  }
  for (const change of [
    { nonce: mid + '=' }, { mid: mid.slice(0, -1) + 'B' }, { digest: x.slice(0, -1) + 'B' },
    { action: 'pull' }, { action: 'status' }, { other: null }, { key: box }, { at: 0 },
  ]) assert.throws(() => signControl({ ...ack, ...change }, reader.privateKey), invalid);
  assert.throws(() => checkMail({ ...signed, from: author.owner }), invalid);
});

test('put and status carry no other fields and require canonical encodings at exact limits', () => {
  const put = { action: 'put', packet };
  const status = { action: 'status', box, mid, digest };
  same(checkMail(put), put);
  same(checkMail(status), status);
  assert.ok(hashMail(checkMail(put)) !== digest);
  for (const bytes of [17, 32 * 1024]) {
    const full = { ...packet, ct: Buffer.alloc(bytes, 7).toString('base64url') };
    same(checkPacket(full), full);
  }
  for (const change of [
    { ct: '' }, { ct: packet.ct + '=' }, { ct: packet.ct.slice(0, -1) + 'B' },
    { ct: Buffer.alloc(16).toString('base64url') }, { ct: Buffer.alloc(32769).toString('base64url') },
    { box: x }, { mid: 0 }, { at: Number.MAX_SAFE_INTEGER + 1 }, { enc: x + '=' }, { from: author.owner },
  ]) assert.throws(() => checkMail({ action: 'put', packet: { ...packet, ...change } }), input);
  for (const bad of [
    null, false, 'put', ack, { ...put, from: author.owner }, { ...status, nonce: mailId() },
    { ...status, digest: digest + '=' }, { ...status, mid: key }, { action: 'pull', box },
    { action: 'put' }, Object.defineProperty({ ...put }, 'packet', getter),
  ]) assert.throws(() => checkMail(bad), input);
});

test('receipts bind the whole request, expected key and deep result, including a signed ack proof', () => {
  const proof = signControl(ack, reader.privateKey);
  const request = hashMail(proof);
  const result = { state: 'taken', box, mid, digest, until: at + 2592000000, proof };
  const body = { key, request, at, result };
  const signed = signReceipt(body, site.privateKey);
  same(verifyReceipt(signed, key), body);
  assert.ok(rawVerify(signed, 'receipt', site));
  assert.ok(request !== hashMail(proof.body));
  assert.throws(() => verifyReceipt(signed, alternate.owner), invalid);
  assert.throws(() => verifyReceipt(signed), invalid);
  assert.throws(() => signReceipt(body, alternate.privateKey), invalid);
  for (const change of [
    { at: at + 1 }, { request: hashMail(packet) }, { key: alternate.owner },
    { result: { ...result, state: 'discarded' } }, { result: { ...result, proof: null } },
  ]) assert.throws(() => verifyReceipt({ ...signed, body: { ...body, ...change } }, key), invalid);
  proof.body.at++;
  const copy = verifyReceipt(signed, key);
  same(verifyControl(copy.result.proof), ack);
  copy.result.proof.body.at++;
  same(verifyControl(verifyReceipt(signed, key).result.proof), ack);
});

test('eight full packets fit one signed receipt, oversized or non-JSON result is refused', () => {
  const large = { ...packet, ct: Buffer.alloc(32768).toString('base64url') };
  const result = { state: 'items', packets: Array.from({ length: 8 }, () => ({ ...large, mid: mailId() })) };
  const body = { key, request: hashMail({}), at, result };
  const receipt = signReceipt(body, site.privateKey);
  same(verifyReceipt(receipt, key), body);
  for (const bad of [null, 0, [], { text: 'x'.repeat(384 * 1024) }, Object.defineProperty({}, 'a', getter)]) {
    assert.throws(() => signReceipt({ ...body, result: bad }, site.privateKey), invalid);
  }
});
