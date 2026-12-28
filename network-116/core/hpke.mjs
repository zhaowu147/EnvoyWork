// RFC 9180 §§4.1, 5.1.1, 5.2. Base mode, single record at sequence 0.
// Only the assistant calls this file. X25519, HKDF and AES-GCM use OpenSSL.
import {
  createCipheriv, createDecipheriv, createHmac, createPublicKey, diffieHellman, hkdfSync,
} from 'node:crypto';
import { types } from 'node:util';
import { invalid } from './wire.mjs';

const empty = Buffer.alloc(0);
const kem = Buffer.from('HPKE-v1KEM\x00\x20', 'ascii');
const suite = Buffer.from('HPKE-v1HPKE\x00\x20\x00\x01\x00\x01', 'ascii');
const tagSize = 16;

function extract(label, input) {
  return createHmac('sha256', empty).update(suite).update(label).update(input).digest();
}

// Pair LabeledExtract with LabeledExpand in a single call to HKDF.
// The only lengths used here are 32, 16 and 12, encoded as two bytes.
function derive(prefix, salt, inputLabel, input, outputLabel, context, length) {
  const ikm = Buffer.concat([prefix, Buffer.from(inputLabel), input]);
  const info = Buffer.concat([Buffer.from([0, length]), prefix, Buffer.from(outputLabel), context]);
  try {
    return Buffer.from(hkdfSync('sha256', ikm, salt, info, length));
  } finally {
    ikm.fill(0);
  }
}

function publicX(key) {
  if (types.isProxy(key) || !types.isKeyObject(key) || key.type !== 'private'
      || key.asymmetricKeyType !== 'x25519') invalid();
  return createPublicKey(key).export({ format: 'jwk' }).x;
}

function schedule(privateKey, remoteX, enc, recipient, info) {
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: remoteX } });
  const dh = diffieHellman({ privateKey, publicKey });
  const kemContext = Buffer.concat([Buffer.from(enc, 'base64url'), Buffer.from(recipient, 'base64url')]);
  const context = Buffer.concat([Buffer.of(0), extract('psk_id_hash', empty), extract('info_hash', info)]);
  let shared;
  try {
    shared = derive(kem, empty, 'eae_prk', dh, 'shared_secret', kemContext, 32);
    return {
      key: derive(suite, shared, 'secret', empty, 'key', context, 16),
      nonce: derive(suite, shared, 'secret', empty, 'base_nonce', context, 12),
    };
  } finally {
    dh.fill(0);
    shared?.fill(0);
  }
}

// sealLetter supplies a new private key for each message. Dual delivery
// sends the resulting packet twice, without repeating the encapsulation.
export function encrypt(ephemeral, recipient, info, aad, plaintext) {
  const enc = publicX(ephemeral);
  const { key, nonce } = schedule(ephemeral, recipient, enc, recipient, info);
  try {
    const cipher = createCipheriv('aes-128-gcm', key, nonce, { authTagLength: tagSize });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { enc, ct: ct.toString('base64url') };
  } finally {
    key.fill(0);
  }
}

export function decrypt(privateKey, enc, info, aad, ct) {
  const { key, nonce } = schedule(privateKey, enc, enc, publicX(privateKey), info);
  let clear;
  try {
    const data = Buffer.from(ct, 'base64url');
    const decipher = createDecipheriv('aes-128-gcm', key, nonce, { authTagLength: tagSize });
    decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-tagSize));
    clear = decipher.update(data.subarray(0, -tagSize));
    decipher.final();
    return clear;
  } catch {
    clear?.fill(0);
    invalid();
  } finally {
    key.fill(0);
  }
}
