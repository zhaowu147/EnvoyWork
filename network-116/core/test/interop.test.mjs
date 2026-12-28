import assert from 'node:assert/strict';
import { sign, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOwner, signPost, verifyPost } from '../index.mjs';

const { subtle } = webcrypto;
const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const domain = 'envoywork.discovery.116.post\n';

// Independent byte paths. The static fixtures below were made with a temporary
// Web Crypto key, without using the reference signer. Only public data remains.
async function verifyRaw(record, message) {
  const rawKey = Buffer.from(record.body.owner.slice(4), 'base64url');
  const key = await subtle.importKey('raw', rawKey, 'Ed25519', false, ['verify']);
  return subtle.verify('Ed25519', key, Buffer.from(record.signature, 'base64url'), message);
}

test('the three public vectors in signing.md verify with both APIs', async () => {
  const guide = readFileSync(new URL('../signing.md', import.meta.url), 'utf8');
  const lines = guide.match(/```jsonl\n([^]+?)\n```/)[1].split('\n');
  const records = lines.map(line => JSON.parse(line));
  assert.equal(records.length, 3);
  const [first, updated, last] = records;
  assert.equal(first.body.text, 'Kyoto cabins');
  assert.equal(updated.body.text, 'Osaka cabins');
  assert.equal(last.body.action, 'withdraw');
  const lengths = [];

  for (const [index, record] of records.entries()) {
    assert.equal(record.body.owner, first.body.owner);
    assert.equal(record.body.id, first.body.id);
    assert.equal(record.body.version, index + 1);
    assert.deepEqual(Object.keys(record.body), Object.keys(record.body).sort());
    const bytes = new TextEncoder().encode(domain + JSON.stringify(record.body));
    lengths.push(bytes.length);
    assert.equal(await verifyRaw(record, bytes), true);
    assert.deepEqual(verifyPost(record), record.body);

    const reordered = Object.fromEntries(Object.entries(record.body).reverse());
    assert.deepEqual(verifyPost({ signature: record.signature, body: reordered }), record.body);
    assert.throws(() => verifyPost({
      ...record, body: { ...record.body, version: index + 2 },
    }), invalid);
  }
  assert.deepEqual(lengths, [245, 254, 134]);
  assert.ok(guide.includes(`${lengths[0]}, ${lengths[1]} and ${lengths[2]} bytes`));
});

test('reference signing agrees with literal UTF-8 bytes including escapes and Unicode', async () => {
  const { owner, privateKey } = createOwner();
  const input = {
    version: 1, owner, action: 'publish', contact: false, audience: 'public',
    id: 'a-1', text: '  京都/宿🚃\n\t"\\\b\f\r\u001f\u2028  ',
    keywords: ['e\u0301', 'É'], expiresAt: null,
  };
  const record = signPost(input, privateKey);
  const expected = '{"action":"publish","audience":"public","contact":false,"expiresAt":null,'
    + '"id":"a-1","keywords":["e\u0301","É"],"owner":"' + owner + '",'
    + String.raw`"text":"  京都/宿🚃\n\t\"\\\b\f\r\u001f` + '\u2028  ","version":1}';
  const bytes = new TextEncoder().encode(domain + expected);
  assert.equal(JSON.stringify(record.body), expected);
  assert.equal(await verifyRaw(record, bytes), true);
  assert.deepEqual(verifyPost(JSON.parse(JSON.stringify(record))), input);
});

test('a Web Crypto signer can use the protocol without the reference signer', async () => {
  const { publicKey, privateKey } = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const rawKey = await subtle.exportKey('raw', publicKey);
  const owner = 'ew1:' + Buffer.from(rawKey).toString('base64url');
  const bytes = new TextEncoder().encode(domain
    + '{"action":"withdraw","id":"p","owner":"' + owner + '","version":2}');
  const signature = Buffer.from(await subtle.sign('Ed25519', privateKey, bytes)).toString('base64url');
  const body = { version: 2, owner, id: 'p', action: 'withdraw' };
  assert.deepEqual(verifyPost({ signature, body }), body);
});

test('legacy payloads, alternative domain and noncanonical signed bytes are rejected', () => {
  const { owner, privateKey } = createOwner();
  const body = { action: 'withdraw', id: 'p', owner, version: 2 };
  const json = JSON.stringify(body);
  for (const text of [
    'envoywork.discovery.v1.owner\n' + json,
    'envoywork.discovery.116.request\n' + json,
    'envoywork.discovery.116.post\r\n' + json,
    domain + JSON.stringify(body, null, 2),
    domain + json + '\n',
    '\uFEFF' + domain + json,
    json,
  ]) {
    const signature = sign(null, Buffer.from(text), privateKey).toString('base64url');
    assert.throws(() => verifyPost({ body, signature }), invalid);
  }
});
