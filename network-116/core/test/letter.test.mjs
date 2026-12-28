import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, signPost } from '../index.mjs';
import { encrypt } from '../hpke.mjs';
import {
  mailId, checkMail, createEncryptionKey, signLetter, verifyLetter, sealLetter, openLetter,
} from '../mail.mjs';

const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const same = (left, right) => assert.ok(isDeepStrictEqual(left, right));
const sender = createOwner();
const recipient = createOwner();
const opening = createEncryptionKey();
const site = { node: 'http://localhost:4321', key: createOwner().owner };
const route = { v: 1, sites: [site], x: opening.x, box: createOwner().owner, until: 5 };
const reply = { ...route, box: createOwner().owner, x: createEncryptionKey().x };
const post = signPost({
  action: 'publish', owner: recipient.owner, version: 1, id: 'sample', audience: 'public',
  text: '🌙', keywords: [], expiresAt: null, contact: route,
}, recipient.privateKey);

function example() {
  const { owner, id, version } = post.body;
  return {
    kind: 'ask', from: sender.owner, to: recipient.owner, thread: mailId(), mid: mailId(), at: 2,
    basis: { owner, id, version, signature: post.signature },
    scope: 'Scope', until: 4, text: '✨', reply: structuredClone(reply),
  };
}

test('five kinds carry an origin signature inside one private envelope with only delivery metadata', () => {
  assert.equal(opening.privateKey.type, 'private');
  assert.equal(opening.privateKey.asymmetricKeyType, 'x25519');
  for (const kind of ['ask', 'accept', 'say', 'reject', 'stop']) {
    const body = { ...example(), kind };
    if (kind === 'reject' || kind === 'stop') body.text = '';
    const signed = signLetter(body, sender.privateKey);
    const bytes = Buffer.from('envoywork.mail.116.letter\n' + JSON.stringify(signed.body));
    const publicKey = createPublicKey(sender.privateKey);
    assert.ok(verify(null, bytes, publicKey, Buffer.from(signed.signature, 'base64url')));
    same(verifyLetter(signed), body);
    const packet = sealLetter(signed, route);
    assert.deepEqual(Object.keys(packet), ['at', 'box', 'ct', 'enc', 'mid']);
    assert.ok(packet.mid === body.mid && packet.box === route.box && packet.at === body.at);
    same(checkMail({ action: 'put', packet }).packet, packet);
    same(openLetter(packet, opening.privateKey), signed);
    assert.equal(Buffer.from(packet.ct, 'base64url').length, Buffer.byteLength(JSON.stringify(signed)) + 16);
  }
});

test('letter validation retains an immutable-by-copy snapshot of all signed fields', () => {
  const source = example();
  const original = structuredClone(source);
  const signed = signLetter(source, sender.privateKey);
  source.basis.version++;
  source.reply.sites.pop();
  const checked = verifyLetter(signed);
  same(checked, original);
  checked.reply.sites[0].key = sender.owner;
  same(verifyLetter(signed), original);
  for (const change of [
    { kind: 'say' }, { from: recipient.owner }, { to: sender.owner }, { thread: mailId() },
    { mid: mailId() }, { at: 3 }, { scope: 'Changed' }, { until: 9 }, { text: '🌙' },
    { basis: { ...original.basis, version: 2 } }, { reply: { ...reply, until: 2 } },
  ]) {
    const altered = { ...signed, body: { ...original, ...change } };
    assert.throws(() => verifyLetter(altered), invalid);
    assert.throws(() => sealLetter(altered, route), invalid);
  }
  for (const key of [opening.privateKey, recipient.privateKey, 'not-a-key', null]) {
    assert.throws(() => signLetter(original, key), invalid);
  }
});

test('body, basis and return path are closed and well-formed, with byte limits before escaping', () => {
  const body = example();
  for (const name of Object.keys(body)) {
    const partial = { ...body };
    delete partial[name];
    assert.throws(() => signLetter(partial, sender.privateKey), invalid);
  }
  for (const change of [
    { text: '' }, { kind: 'accept', text: '' }, { kind: 'say', text: '' }, { kind: 'stop', text: null },
    { kind: 'message' }, { text: ' ' }, { text: '🚃'.repeat(1024) + 'x' }, { scope: '🚃'.repeat(64) + 'x' },
    { text: '\ud800' }, { scope: ' ' }, { scope: '\udfff' }, { at: -1 }, { until: 2.5 },
    { thread: body.thread + '=' }, { mid: body.mid.slice(0, -1) + 'B' }, { to: 'invalid' }, { extra: 0 },
    { reply: false }, { reply: { ...reply, box: sender.owner } },
    ...[{ owner: '' }, { id: '/' }, { signature: '' }, { version: 0 }, { custom: true }]
      .map(update => ({ basis: { ...body.basis, ...update } })),
  ]) assert.throws(() => signLetter({ ...body, ...change }, sender.privateKey), invalid);
  for (const text of ['🚃'.repeat(1024), '\0'.repeat(4096)]) {
    const input = { ...body, scope: '\0'.repeat(256), text };
    const sealed = sealLetter(signLetter(input, sender.privateKey), route);
    same(openLetter(sealed, opening.privateKey).body, input);
  }
});

function changed(value) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[0] ^= 1;
  return bytes.toString('base64url');
}

test('fresh encapsulation and authenticated box, message ID and time with no fallback', () => {
  const signed = signLetter(example(), sender.privateKey);
  const first = sealLetter(signed, route);
  const second = sealLetter(signed, route);
  assert.ok(first.enc !== second.enc && first.ct !== second.ct);
  for (const patch of [
    { ct: changed(first.ct) }, { enc: second.enc }, { box: reply.box }, { mid: mailId() }, { at: first.at + 1 },
  ]) assert.throws(() => openLetter({ ...first, ...patch }, opening.privateKey), invalid);
  for (const key of [sender.privateKey, createEncryptionKey().privateKey, 'not-a-key', null]) {
    assert.throws(() => openLetter(first, key), invalid);
  }
  same(openLetter(first, opening.privateKey), signed);
});

test('valid HPKE encoding alone cannot replace canonical signed bytes or matching inner fields', () => {
  const signed = signLetter(example(), sender.privateKey);
  const { mid, at } = signed.body;
  const { box } = route;
  const info = Buffer.from('envoywork.mail.116.hpke\n');
  const canonical = JSON.stringify(signed);
  const forged = JSON.stringify({ ...signed, signature: changed(signed.signature) });
  for (const [outer, clear] of [
    [{ at: at + 1, box, mid }, canonical], [{ at, box, mid: mailId() }, canonical],
    [{ at, box, mid }, forged], [{ at, box, mid }, canonical + ' '],
    [{ at, box, mid }, '{"body":null,' + canonical.slice(1)],
    [{ at, box, mid }, Buffer.of(0xff)],
  ]) {
    const privateKey = createEncryptionKey().privateKey;
    const sealed = encrypt(privateKey, route.x, info, Buffer.from(JSON.stringify(outer)), Buffer.from(clear));
    assert.throws(() => openLetter({ ...outer, ...sealed }, opening.privateKey), invalid);
  }
});
