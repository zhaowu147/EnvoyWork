import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, hkdfSync } from 'node:crypto';
import test from 'node:test';
import { decrypt, encrypt } from '../hpke.mjs';

// RFC 9180 A.1.1 and A.1.1.1, public test input only, sequence 0.
// https://www.rfc-editor.org/rfc/rfc9180.html#appendix-A.1.1
const hex = s => Buffer.from(s, 'hex');
const info = hex('4f6465206f6e2061204772656369616e2055726e');
const aad = hex('436f756e742d30');
const pt = hex('4265617574792069732074727574682c20747275746820626561757479');
const expected = hex('f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a9'
  + '6d8770ac83d07bea87e13c512a');

// DeriveKeyPair from §7.1.3, independently of the single-use HPKE module.
function vectorKey(ikm, pub) {
  const input = Buffer.concat([Buffer.from('HPKE-v1KEM\x00\x20dkp_prk'), hex(ikm)]);
  const label = Buffer.from('\x00\x20HPKE-v1KEM\x00\x20sk');
  const material = Buffer.from(hkdfSync('sha256', input, Buffer.alloc(0), label, 32));
  const x = hex(pub).toString('base64url');
  try {
    const key = createPrivateKey({ format: 'jwk', key: {
      kty: 'OKP', crv: 'X25519', x, d: material.toString('base64url'),
    } });
    assert.ok(createPublicKey(key).export({ format: 'jwk' }).x === x);
    return { key, x };
  } finally {
    material.fill(0);
  }
}

test('RFC 9180 A.1 Base, DHKEM X25519 / HKDF-SHA256 / AES-128-GCM, sequence 0', () => {
  const sender = vectorKey(
    '7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234',
    '37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431',
  );
  const recipient = vectorKey(
    '6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037',
    '3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d',
  );
  const packet = encrypt(sender.key, recipient.x, info, aad, pt);
  assert.ok(packet.enc === sender.x);
  assert.ok(Buffer.from(packet.ct, 'base64url').equals(expected));
  assert.ok(decrypt(recipient.key, sender.x, info, aad, expected.toString('base64url')).equals(pt));
  for (const [context, associated] of [[Buffer.alloc(0), aad], [info, Buffer.alloc(0)]]) {
    assert.throws(() => decrypt(recipient.key, sender.x, context, associated, packet.ct),
      { code: 'INVALID_RECORD' });
  }
});
