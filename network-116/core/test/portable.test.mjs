import assert from 'node:assert/strict';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOwner, pairId, signPost, toHead, verifyHead, verifyPost } from '../index.mjs';
import { verifyMeshItem } from '../mesh.mjs';
import {
  portableHead, signPortable, verifyPortable, verifyPortableHead, verifyPortableItem,
} from '../portable.mjs';

const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const author = createOwner();
const second = createOwner();
const now = 1800000000000;
const domain = 'envoywork.discovery.116.portable\n';
const pair = pairId('http://127.0.0.1:2', 'http://127.0.0.1:3');
const base = {
  version: 5, id: 'notes', portable: 1, action: 'publish', owner: author.owner,
  text: ' A "quote"\nCafe\u0301 📝 ', keywords: ['route', 'maps'], audience: 'public', contact: false,
  expiresAt: null,
};
const removed = { version: 6, id: 'notes', portable: 1, action: 'withdraw', owner: author.owner };
const publish = (edit = {}, who = author) =>
  signPortable({ ...base, owner: who.owner, ...edit }, who.privateKey);
const withdraw = signPortable(removed, author.privateKey);
const json = object => JSON.stringify(object, Object.keys(object).sort());
const hash = body => createHash('sha256').update(json(body)).digest('base64url');
const reverse = object => Object.fromEntries(Object.entries(object).reverse());

function independentlyCheck({ record, head, bytes }) {
  const { signature, ...unsigned } = head;
  assert.equal(hash(record.body), unsigned.digest);
  assert.equal(signature, record.signature);
  const payload = Buffer.from(domain + json(unsigned));
  assert.equal(payload.length, bytes);
  const key = createPublicKey({
    format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: unsigned.owner.slice(4) },
  });
  assert.ok(verify(null, payload, key, Buffer.from(signature, 'base64url')));
  assert.deepEqual(verifyPortable({ body: reverse(record.body), signature }), record.body);
  assert.deepEqual(verifyPortableHead(reverse(head)), head);
  assert.deepEqual(portableHead(record), head);
}

test('both public guide vectors and fresh signatures use the same canonical byte order', () => {
  const guide = readFileSync(new URL('../portable.md', import.meta.url), 'utf8');
  const examples = guide.split('```jsonl\n')[1].split('\n```')[0].split('\n').map(line => JSON.parse(line));
  assert.deepEqual(examples.map(v => v.head.action), ['publish', 'withdraw']);
  examples.forEach(independentlyCheck);
  for (const record of [publish(), publish({ expiresAt: now + 1 }), withdraw]) {
    const head = portableHead(record);
    const { signature, ...body } = head;
    assert.equal(JSON.stringify(record.body), json(record.body));
    assert.equal(JSON.stringify(body), json(body));
    independentlyCheck({ record, head, bytes: Buffer.byteLength(domain + json(body)) });
    assert.deepEqual(signPortable(reverse(record.body), author.privateKey), record);
  }
});

test('body and head checks preserve exact content and reject substitutions, even signed bad withdrawal digests', () => {
  const words = ['a', 'b'];
  const record = publish({ keywords: words });
  words.reverse();
  verifyPortable(record).keywords.reverse();
  assert.deepEqual(record.body.keywords, ['a', 'b']);
  for (const change of [
    { owner: second.owner }, { id: 'other' }, { version: 6 }, { expiresAt: now },
    { text: base.text.normalize('NFC') }, { keywords: words }, { pair }, { portable: 2 },
  ]) {
    const altered = { ...record, body: { ...record.body, ...change } };
    assert.throws(() => verifyPortable(altered), invalid);
    assert.throws(() => portableHead(altered), invalid);
  }
  const { signature, ...head } = portableHead(withdraw);
  const signHead = (body, prefix = domain) => ({
    ...body, signature: sign(null, Buffer.from(prefix + json(body)), author.privateKey).toString('base64url'),
  });
  for (const change of [
    { digest: hash(record.body) }, { expiresAt: now }, { digest: head.digest + '=' }, { pair },
    { id: '' }, { portable: false }, { action: 'delete' },
  ]) assert.throws(() => verifyPortableHead(signHead({ ...head, ...change })), invalid);
  for (const prefix of ['envoywork.discovery.116.post\n', 'envoywork.discovery.116.pair\n', domain.trim()]) {
    const wrong = signHead(head, prefix);
    assert.throws(() => verifyPortableHead(wrong), invalid);
    assert.throws(() => verifyPortable({ body: removed, signature: wrong.signature }), invalid);
  }
  assert.throws(() => verifyPortableHead({ ...head, signature: signature + '=' }), invalid);
  assert.throws(() => verifyPortable({ ...record, extra: false }), invalid);
  assert.throws(() => signPortable(base, second.privateKey), invalid);
});

test('only exact public display records and dense bounded UTF-8 fields can be signed', () => {
  const limit = {
    text: '🧭'.repeat(1024), keywords: Array(16).fill('📝'.repeat(24)), id: '_'.repeat(80),
    version: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER,
  };
  assert.equal(verifyPortable(publish(limit)).version, limit.version);
  const trap = { enumerable: true, get() { assert.fail('unexpected getter'); } };
  const accessor = Object.defineProperty(['x'], 0, trap);
  for (const change of [
    { text: limit.text + 'x' }, { text: '\ud800' }, { text: ' ' }, { keywords: Array(17).fill('a') },
    { keywords: [limit.keywords[0] + 'x'] }, { keywords: [null] }, { keywords: [' '] },
    { keywords: Array(1) }, { keywords: accessor }, { keywords: new Proxy([], {}) },
    { keywords: Object.assign([], { extra: 1 }) }, { id: limit.id + 'x' }, { id: 'a/b' },
    { owner: 'invalid' }, { version: 0 }, { version: 1.5 }, { version: 2 ** 53 },
    { expiresAt: 0 }, { expiresAt: '1' }, { audience: 'private' }, { portable: '1' },
    { contact: true }, { contact: {} }, { node: 'local' }, { pair }, { [Symbol()]: true },
  ]) assert.throws(() => publish(change), invalid);
  for (const input of [base, removed]) {
    for (const field of Object.keys(input)) {
      const copy = { ...input };
      delete copy[field];
      assert.throws(() => signPortable(copy, author.privateKey), invalid);
    }
  }
  for (const input of [{ ...removed, expiresAt: null }, { ...removed, contact: false },
    Object.defineProperty({ ...base }, 'text', trap), new Proxy(base, {})]) {
    assert.throws(() => signPortable(input, author.privateKey), invalid);
  }
});

test('old and portable signatures stay separate for the same owner, ID, action and version', () => {
  for (const current of [publish(), withdraw]) {
    const { portable, ...plain } = current.body;
    assert.throws(() => verifyPost(current), invalid);
    assert.throws(() => verifyHead(portableHead(current)), invalid);
    for (const body of [plain, { ...plain, pair }]) {
      const old = signPost(body, author.privateKey);
      assert.deepEqual(verifyPost(old), body);
      assert.throws(() => verifyPortable(old), invalid);
      assert.throws(() => verifyPortable({ ...old, body: current.body }), invalid);
      assert.throws(() => verifyPost({ ...current, body }), invalid);
      if (body.pair) assert.throws(() => verifyPortableHead(toHead(old)), invalid);
      const lane = plain.action === 'publish' ? 'state' : 'withdraw';
      assert.throws(() => verifyPortableItem({ record: old }, lane), invalid);
      assert.throws(() => verifyMeshItem({ record: current }, lane), invalid);
    }
  }
});

test('withdrawals, live publications, expiry and ordered conflict evidence stay on their own lanes', () => {
  const active = publish({ expiresAt: now + 1 });
  const expired = publish({ expiresAt: now });
  const a = portableHead(expired);
  const b = portableHead(publish({ text: 'Other text', expiresAt: now - 1 }));
  for (const [item, lane] of [
    [{ record: withdraw }, 'withdraw'], [{ record: active }, 'state'], [{ record: publish() }, 'state'],
    [{ expired: a }, 'state'], [{ conflict: [b, a] }, 'state'],
  ]) {
    assert.deepEqual(verifyPortableItem(item, lane, now), item);
    assert.throws(() => verifyPortableItem(item, lane === 'state' ? 'withdraw' : 'state', now), invalid);
    assert.throws(() => verifyPortableItem(item, lane, NaN), invalid);
    assert.throws(() => verifyPortableItem(item, 'other', now), invalid);
  }
  for (const item of [
    { record: expired }, { expired: portableHead(publish()) }, { expired: portableHead(active) },
    { expired: portableHead(withdraw) }, { record: active, expired: a }, { head: a }, {},
    ...[[a], [a, b, b], [b, b], [a, portableHead(withdraw)], [a, portableHead(publish({ id: 'other' }))],
      [a, portableHead(publish({ version: 6 }))], [a, portableHead(publish({}, second))],
      [a, { ...b, signature: a.signature }]].map(conflict => ({ conflict })),
  ]) assert.throws(() => verifyPortableItem(item, 'state', now), invalid);
});
