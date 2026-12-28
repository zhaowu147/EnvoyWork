// Synthetic parties following mailbox/test/messages.test.mjs. Their routes
// bind the real temporary mailbox key. No transport or outside identity.
import assert from 'node:assert/strict';
import { createOwner, signPost } from '../../core/index.mjs';
import {
  createEncryptionKey, hashMail, mailId, openLetter, sealLetter, signControl, signLetter,
} from '../../core/mail.mjs';

export const day = 86_400_000;
export const retention = 30 * day;
export const cipherBytes = 4096;

export function boxFor(key) {
  const signer = createOwner();
  const encryption = createEncryptionKey();
  const box = signer.owner;
  const route = {
    v: 1, box, x: encryption.x, until: Date.now() + 60 * day,
    sites: [{ node: 'http://127.0.0.1:8101', key }],
  };
  function control(action, fields = {}) {
    return signControl({ action, box, key, at: Date.now(), nonce: mailId(), ...fields }, signer.privateKey);
  }
  function open(packet) {
    return openLetter(packet, encryption.privateKey);
  }
  return { route, control, open };
}

export function makeLetters(receiver, reply) {
  const from = createOwner();
  const to = createOwner();
  const basis = { owner: to.owner, id: 'fixture', version: 1 };
  const post = signPost({
    action: 'publish', ...basis, text: 'sample', keywords: [], expiresAt: null,
    contact: receiver.route, audience: 'public',
  }, to.privateKey);
  function sign(text) {
    return signLetter({
      kind: 'ask', from: from.owner, to: to.owner, at: Date.now(), until: receiver.route.until,
      basis: { ...basis, signature: post.signature }, scope: 'sample', thread: mailId(), mid: mailId(),
      text, reply: reply.route,
    }, from.privateKey);
  }
  // Calibrate once, outside the store. The encoded envelope includes the
  // signature and the authentication tag, so a 4 KiB text would be too big.
  const probe = sealLetter(sign('x'), receiver.route);
  const text = 'x'.repeat(cipherBytes - Buffer.byteLength(probe.ct, 'base64url') + 1);
  return () => {
    const signed = sign(text);
    const packet = sealLetter(signed, receiver.route);
    assert.equal(Buffer.byteLength(packet.ct, 'base64url'), cipherBytes);
    return { packet, digest: hashMail(packet), signature: signed.signature };
  };
}
