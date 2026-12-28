import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import {
  POST_SCHEMA, createOwner, isId, isOwner, signPost, verifyPost,
} from '../index.mjs';

const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };

function post(owner) {
  return {
    action: 'publish', owner, id: 'post-1', version: 1,
    text: '京都民宿', keywords: ['民泊運営', '京都'],
    audience: 'public', expiresAt: null, contact: false,
  };
}

function withdrawal(owner) {
  return { action: 'withdraw', owner, id: 'post-1', version: 2 };
}

// A valid signature must never override the field or audience restrictions.
// Sign the synthetic JSON directly to exercise the independent receiving side.
function rawRecord(body, key) {
  const data = JSON.stringify(body, Object.keys(body).sort());
  const bytes = Buffer.from('envoywork.discovery.116.post\n' + data);
  return { body, signature: sign(null, bytes, key).toString('base64url') };
}

function rejectBoth(body, key) {
  assert.throws(() => signPost(body, key), invalid);
  assert.throws(() => verifyPost(rawRecord(body, key)), invalid);
}

test('offline owner format is the raw Ed25519 public key and no credentials are signed', () => {
  const { owner, privateKey } = createOwner();
  assert.equal(privateKey.type, 'private');
  assert.equal(privateKey.asymmetricKeyType, 'ed25519');
  const x = createPublicKey(privateKey).export({ format: 'jwk' }).x;
  assert.equal(owner, 'ew1:' + x);
  assert.ok(isOwner(owner));
  assert.equal(Buffer.from(x, 'base64url').length, 32);
  const record = signPost(post(owner), privateKey);
  assert.deepEqual(Object.keys(record).sort(), ['body', 'signature']);
  assert.deepEqual(record.body, post(owner));
  assert.equal(Buffer.from(record.signature, 'base64url').length, 64);
  assert.deepEqual(signPost(post(owner), privateKey), record);
  assert.notEqual(createOwner().owner, owner);
});

test('strict address, id and canonical unpadded base64url encodings', () => {
  const { owner, privateKey } = createOwner();
  const record = signPost(post(owner), privateKey);
  const x = owner.slice(4);
  for (const value of [
    null, true, 1, {}, [], 'ew1:', x, 'ewa1:' + x, 'EW1:' + x,
    owner + '=', owner + '\n', owner.slice(0, -1), owner.slice(0, -1) + 'B',
    'ew1:+' + x.slice(1), 'ew1:/' + x.slice(1),
  ]) assert.equal(isOwner(value), false);
  for (const value of ['_', '-', '0', 'a9Z_-', 'A'.repeat(80)]) assert.equal(isId(value), true);
  for (const value of [
    null, false, 1, {}, [], '', 'A'.repeat(81), 'a b', 'k.', 'a\n', 'a/b', '京', 'Ａ',
  ]) assert.equal(isId(value), false);

  // Changing only unused base64url bits must fail even if decoding yields the same bytes.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const { signature } = record;
  const alternate = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)) + 1];
  assert.deepEqual(Buffer.from(alternate, 'base64url'), Buffer.from(signature, 'base64url'));
  for (const value of [
    null, 12, true, {}, [], '', signature + '=', signature + '\n', alternate,
    signature.slice(0, -1), '+' + signature.slice(1), '/' + signature.slice(1),
  ]) assert.throws(() => verifyPost({ ...record, signature: value }), invalid);
});

test('fields are exact for each operation, including records signed by the original owner', () => {
  const { owner, privateKey } = createOwner();
  const original = post(owner);
  const withdrawn = withdrawal(owner);
  for (const input of [original, withdrawn]) {
    for (const key of Object.keys(input)) {
      const partial = { ...input };
      delete partial[key];
      rejectBoth(partial, privateKey);
    }
    rejectBoth({ ...input, permit: 'legacy' }, privateKey);
  }
  for (const override of [
    { action: 'profile' }, { action: 'withdraw' }, { action: null },
    { audience: 'private' }, { audience: ['public'] }, { contact: true },
    { contact: 0 }, { contact: 'false' }, { receipt: 'extra' },
    { id: 'valid-id ' }, { owner: 'ewa1:' + owner.slice(4) },
  ]) rejectBoth({ ...original, ...override }, privateKey);
  rejectBoth({ ...withdrawn, text: original.text }, privateKey);
  rejectBoth({ ...withdrawn, audience: 'public' }, privateKey);

  const record = signPost(original, privateKey);
  for (const value of [
    undefined, null, false, '{}', [record], {}, { body: original },
    { signature: record.signature }, { ...record, permit: null }, { ...record, body: [] },
  ]) assert.throws(() => verifyPost(value), invalid);
});

test('byte, character, word count and Unicode boundaries are checked before signing and accepting', () => {
  const { owner, privateKey } = createOwner();
  const base = post(owner);
  const full = {
    ...base,
    id: 'A'.repeat(80),
    text: '京'.repeat(1364) + '🚃',
    keywords: Array(16).fill('🚃'.repeat(24)),
  };
  assert.equal(Buffer.byteLength(full.text), 4096);
  assert.equal(Buffer.byteLength(full.keywords[0]), 96);
  for (const body of [full, { ...base, keywords: [] }, { ...base, text: '\t 宿 \n' }]) {
    assert.deepEqual(verifyPost(signPost(body, privateKey)), body);
  }
  for (const text of [
    null, 7, [], '', ' \n\t', '\u3000', '\ud800', 'a\udc00b', full.text + 'a', 'a'.repeat(4097),
  ]) rejectBoth({ ...base, text }, privateKey);
  for (const keywords of [
    {}, null, '京都', [''], [' '], ['\udfff'], [null], [true], [['word']],
    Array(17).fill('a'), [full.keywords[0] + 'x'], ['a'.repeat(97)],
  ]) rejectBoth({ ...base, keywords }, privateKey);
});

test('positive safe integers are mandatory, including expired posts and standalone later versions', () => {
  const { owner, privateKey } = createOwner();
  for (const value of [0, -1, -0, 0.1, '1', NaN, Infinity, 2 ** 53, false]) {
    rejectBoth({ ...post(owner), version: value }, privateKey);
    rejectBoth({ ...withdrawal(owner), version: value }, privateKey);
    rejectBoth({ ...post(owner), expiresAt: value }, privateKey);
  }
  rejectBoth({ ...post(owner), version: null }, privateKey);
  for (const value of [1, Number.MAX_SAFE_INTEGER]) {
    const body = { ...post(owner), version: value, expiresAt: value };
    assert.deepEqual(verifyPost(signPost(body, privateKey)), body);
  }
});

test('a changed field, signature swap or different signing key never authenticates the original', () => {
  const { owner, privateKey } = createOwner();
  const other = createOwner();
  const first = signPost(post(owner), privateKey);
  const last = signPost(withdrawal(owner), privateKey);
  for (const override of [
    { owner: other.owner }, { id: 'post-2' }, { version: 2 }, { text: '大阪民宿' },
    { keywords: first.body.keywords.toReversed() }, { keywords: ['宿'] }, { expiresAt: 1 },
    { text: '京都民宿 ' },
  ]) {
    const body = { ...first.body, ...override };
    assert.throws(() => verifyPost({ body, signature: first.signature }), invalid);
  }
  assert.throws(() => verifyPost({ ...last, signature: first.signature }), invalid);
  assert.throws(() => verifyPost({ ...first, signature: last.signature }), invalid);
  for (const body of [first.body, last.body]) {
    assert.throws(() => verifyPost(rawRecord(body, other.privateKey)), invalid);
    for (const key of [
      undefined, null, 'a public address', {}, new Proxy(privateKey, {}), createPublicKey(privateKey),
      generateKeyPairSync('x25519').privateKey, other.privateKey,
    ]) assert.throws(() => signPost(body, key), invalid);
  }
  const separate = signPost(post(other.owner), other.privateKey);
  assert.equal(verifyPost(separate).owner, other.owner);
});

test('input objects cannot change the returned canonical snapshot', () => {
  const { owner, privateKey } = createOwner();
  const input = post(owner);
  const record = signPost(input, privateKey);
  input.keywords.pop();
  input.id = 'edited';
  assert.deepEqual(record.body, post(owner));
  const checked = verifyPost(record);
  record.body.keywords.pop();
  record.body.version = 2;
  assert.deepEqual(checked, post(owner));
  assert.deepEqual(Object.keys(checked), Object.keys(checked).sort());
});

test('rejects getters, extra hidden keys, proxies, sparse arrays and non-JSON data without side effects', () => {
  const { owner, privateKey } = createOwner();
  const record = signPost(post(owner), privateKey);
  const getter = { enumerable: true, get() { assert.fail('unexpected getter call'); } };
  const sparse = Array(2);
  sparse[1] = '京都';
  const words = post(owner).keywords;
  for (const body of [
    new Proxy(record.body, {}),
    Object.assign(Object.create({ inherited: 1 }), record.body),
    Object.defineProperty(post(owner), 'text', getter),
    Object.defineProperty(post(owner), 'extra', { value: true }),
    { ...record.body, [Symbol('extra')]: 1 },
    { ...record.body, keywords: sparse },
    { ...record.body, keywords: Object.assign([...words], { extra: 1 }) },
    { ...record.body, keywords: Object.defineProperty([...words], '0', getter) },
  ]) {
    assert.throws(() => signPost(body, privateKey), invalid);
    assert.throws(() => verifyPost({ ...record, body }), invalid);
  }
  const altered = Object.defineProperty({ ...record }, 'body', getter);
  assert.throws(() => verifyPost(altered), invalid);
});

test('MCP submit schema serializes as a plain closed object with two exact body variants', () => {
  const schema = JSON.parse(JSON.stringify(POST_SCHEMA));
  assert.deepEqual(schema, POST_SCHEMA);
  assert.deepEqual(schema.required, ['body', 'signature']);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  const variants = schema.properties.body.oneOf;
  assert.equal(variants.length, 2);
  const { owner, privateKey } = createOwner();
  for (const example of [post(owner), withdrawal(owner)]) {
    const variant = variants.find(item => item.properties.action.const === example.action);
    assert.deepEqual(variant.required, Object.keys(example).sort());
    assert.equal(variant.additionalProperties, false);
    assert.match(owner, new RegExp(variant.properties.owner.pattern));
    assert.match(signPost(example, privateKey).signature, new RegExp(schema.properties.signature.pattern));
    assert.equal(variant.properties.version.maximum, Number.MAX_SAFE_INTEGER);
  }
  const fields = variants.find(v => v.properties.action.const === 'publish').properties;
  assert.deepEqual(fields.contact.oneOf[0], { type: 'boolean', const: false });
  assert.deepEqual(fields.contact.oneOf[1].required, ['box', 'sites', 'until', 'v', 'x']);
  assert.equal(fields.audience.const, 'public');
  assert.equal(fields.keywords.maxItems, 16);
  assert.equal(fields.keywords.items.maxLength, 96);
  assert.equal(fields.text.maxLength, 4096);
  assert.throws(() => POST_SCHEMA.properties.body.oneOf[0].required.pop(), TypeError);
});
