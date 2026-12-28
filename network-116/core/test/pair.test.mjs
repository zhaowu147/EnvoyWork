import assert from 'node:assert/strict';
import { createHash, sign, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createOwner, pairId, PAIR_POST_SCHEMA, POST_SCHEMA, signPost, toHead, verifyHead, verifyPost,
} from '../index.mjs';

const a = 'https://alpha.example';
const b = 'https://beta.example';
const fixedPair = '1zJGrXF7okZbTS8TtbWowJJnCiB3-wLYxG70RojJAlc';
const domain = 'envoywork.discovery.116.pair\n';
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };

function post(owner) {
  return {
    version: 1, owner, contact: false, expiresAt: 1, text: '京都🚃\n民宿',
    id: 'stay', pair: fixedPair, keywords: ['e\u0301', '京都/宿'], action: 'publish', audience: 'public',
  };
}

function rawSignature(object, privateKey, prefix = domain) {
  const bytes = Buffer.from(prefix + JSON.stringify(object, Object.keys(object).sort()));
  return sign(null, bytes, privateKey).toString('base64url');
}

test('pairId uses sorted canonical origins, including nondefault ports and loopback', () => {
  assert.equal(pairId(a, b), fixedPair);
  assert.equal(pairId(b, a), fixedPair);
  assert.notEqual(pairId(a, b + ':444'), fixedPair);
  for (const local of ['http://127.0.0.1:1', 'http://127.99.0.5', 'http://[::1]', 'http://localhost']) {
    assert.equal(pairId(a, local), pairId(local, a));
  }
  for (const invalid of [
    a, 1, {}, null, undefined, '', 'http://remote.example', 'http://127.not-local.example',
    'https://ALPHA.example', 'https://alpha.example:443', b + '/', b + ':0', b + '#path',
    b + '?query', 'https://user@beta.example', ' ' + b, 'https://beta.example:00444', b + '/a',
    'http://127.1', 'http://127.0.0.1:65536', 'file:///tmp', 'https://' + 'b'.repeat(1024),
  ]) assert.throws(() => pairId(a, invalid), { code: 'INVALID_INPUT' });
});

test('the public Web Crypto fixtures in pair.md verify as complete records and as independent heads', async () => {
  const guide = readFileSync(new URL('../pair.md', import.meta.url), 'utf8');
  const lines = guide.match(/```jsonl\n([^]+?)\n```/)[1].split('\n');
  assert.equal(lines.length, 2);
  for (const [index, line] of lines.entries()) {
    const { record, head, bytes } = JSON.parse(line);
    const { signature, ...unsigned } = head;
    assert.equal(head.action, index === 0 ? 'publish' : 'withdraw');
    assert.equal(head.pair, fixedPair);
    assert.equal(head.version, index + 1);
    assert.deepEqual(Object.keys(record.body), Object.keys(record.body).sort());
    assert.deepEqual(Object.keys(unsigned), Object.keys(unsigned).sort());
    const digest = createHash('sha256').update(JSON.stringify(record.body)).digest('base64url');
    assert.equal(head.digest, digest);
    assert.equal(record.signature, signature);
    const message = new TextEncoder().encode(domain + JSON.stringify(unsigned));
    assert.equal(message.length, bytes);
    const raw = Buffer.from(head.owner.slice(4), 'base64url');
    const key = await webcrypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify']);
    assert.equal(await webcrypto.subtle.verify('Ed25519', key, Buffer.from(signature, 'base64url'), message), true);
    assert.deepEqual(verifyPost(record), record.body);
    assert.deepEqual(toHead(record), head);
    assert.deepEqual(verifyHead(Object.fromEntries(Object.entries(head).reverse())), head);
  }
});

test('pair signing matches independent sorted canonical JSON and preserves expired evidence', () => {
  const { owner, privateKey } = createOwner();
  const input = post(owner);
  const record = signPost(input, privateKey);
  const canonical = JSON.stringify(input, Object.keys(input).sort());
  const digest = createHash('sha256').update(canonical).digest('base64url');
  const expected = {
    version: 1, owner, digest, action: 'publish', expiresAt: 1, id: input.id, pair: fixedPair,
  };
  assert.equal(JSON.stringify(record.body), canonical);
  assert.equal(rawSignature(expected, privateKey), record.signature);
  const head = toHead(record);
  assert.deepEqual(head, { ...expected, signature: record.signature });
  assert.deepEqual(verifyHead(head), head);
  for (const changed of [
    { text: '大阪' }, { keywords: input.keywords.toReversed() }, { pair: pairId(a, 'https://other.test') },
    { expiresAt: null }, { contact: true }, { version: 3 }, { id: 'other' },
  ]) {
    const altered = { ...record, body: { ...input, ...changed } };
    assert.throws(() => verifyPost(altered), invalid);
    assert.throws(() => toHead(altered), invalid);
  }
});

test('single-site and pair schemas and signing domains stay separate', () => {
  const { owner, privateKey } = createOwner();
  const { pair, ...body } = post(owner);
  const local = signPost(body, privateKey);
  const dual = signPost({ ...body, pair }, privateKey);
  assert.throws(() => toHead(local), invalid);
  assert.throws(() => verifyPost({ ...dual, signature: local.signature }), invalid);
  assert.throws(() => verifyPost({ ...local, signature: dual.signature }), invalid);
  for (const prefix of ['envoywork.discovery.116.post\n', domain]) {
    const signature = rawSignature(dual.body, privateKey, prefix);
    assert.throws(() => verifyPost({ body: dual.body, signature }), invalid);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(PAIR_POST_SCHEMA)), PAIR_POST_SCHEMA);
  for (const variant of POST_SCHEMA.properties.body.oneOf) {
    assert.equal(Object.hasOwn(variant.properties, 'pair'), false);
  }
  for (const variant of PAIR_POST_SCHEMA.properties.body.oneOf) {
    assert.equal(variant.required.includes('pair'), true);
    assert.equal(variant.additionalProperties, false);
    assert.match(pair, new RegExp(variant.properties.pair.pattern));
  }
  for (const value of [null, '', true, undefined, [], pair + '=', pair.slice(0, -1) + 'B']) {
    assert.throws(() => signPost({ ...body, pair: value }, privateKey), invalid);
  }
});

test('strict flat head fields, no arbitrary signed withdrawal digest or unsigned replacement', () => {
  const { owner, privateKey } = createOwner();
  const body = { action: 'withdraw', id: 'stay', pair: fixedPair, owner, version: 2 };
  const record = signPost(body, privateKey);
  const head = toHead(record);
  assert.equal(head.expiresAt, null);
  assert.deepEqual(verifyHead(head), head);
  for (const key of Object.keys(head)) {
    const missing = { ...head };
    delete missing[key];
    assert.throws(() => verifyHead(missing), invalid);
  }
  const { signature, ...unsigned } = head;
  const changed = [
    { digest: fixedPair }, { expiresAt: 123 }, { pair: null }, { action: 'fake' }, { version: 0 },
    { id: 'other' }, { pair: fixedPair.slice(0, -1) + 'B' }, { text: 'extra' },
    { id: 'space in ID' }, { digest: 'x' }, { version: 2 ** 53 },
  ];
  for (const override of changed) {
    const bad = { ...unsigned, ...override };
    assert.throws(() => verifyHead({ ...bad, signature }), invalid);
    assert.throws(() => verifyHead({ ...bad, signature: rawSignature(bad, privateKey) }), invalid);
  }
  assert.throws(() => verifyHead(record), invalid);
  assert.throws(() => verifyHead({ ...head, signature: signature + '=' }), invalid);
  assert.throws(() => verifyHead({ ...head, action: 'publish' }), invalid);
  assert.throws(() => verifyHead({ ...head, version: 99 }), invalid);
  assert.throws(() => verifyHead(Object.defineProperty({ ...head }, 'pair', {
    get() { assert.fail('unexpected accessor'); },
  })), invalid);
});
