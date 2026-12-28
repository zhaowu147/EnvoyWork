// Synchronous, stateless protocol checks. No delivery, clock or authority decisions.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { types } from 'node:util';
import {
  SIGNATURE, isId, isOwner, positive, digestString, checkedText, checkedRoute,
  invalid, requireObject, field, copyFields, signBytes, authenticate,
} from './wire.mjs';
import { encrypt, decrypt } from './hpke.mjs';

const maxCipher = 32 * 1024;
const maxResult = 384 * 1024;
const maxJSON = 512 * 1024;
const info = Buffer.from('envoywork.mail.116.hpke\n');
const controlFields = ['action', 'at', 'box', 'key', 'nonce'];
const letterFields = ['at', 'basis', 'from', 'kind', 'mid', 'reply', 'scope', 'text', 'thread', 'to', 'until'];

function inputError() {
  throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
}

// Stringify sorted pairs directly. Re-inserting sorted keys into an object
// would make JSON.stringify reorder numeric property names such as "10","2".
function canonical(value, budget = maxJSON) {
  let remaining = budget;
  let count = 0;
  const chunks = [];
  function emit(s) {
    remaining -= Buffer.byteLength(s);
    if (remaining < 0) invalid();
    chunks.push(s);
  }
  function string(s) {
    if (s.length > remaining || !s.isWellFormed()) invalid();
    emit(JSON.stringify(s));
  }
  function visit(item, depth) {
    if (depth > 16 || ++count > 8192 || types.isProxy(item)) invalid();
    if (typeof item === 'string') return string(item);
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return emit(JSON.stringify(item));
    if (Array.isArray(item)) {
      if (item.length > 8192 || Object.getPrototypeOf(item) !== Array.prototype
          || Reflect.ownKeys(item).length !== item.length + 1) invalid();
      emit('[');
      for (let i = 0; i < item.length; i++) {
        if (i) emit(',');
        visit(field(item, i), depth + 1);
      }
      return emit(']');
    }
    requireObject(item);
    const keys = Reflect.ownKeys(item);
    if (keys.length > 8192 || keys.some(key => typeof key !== 'string' || key.length > remaining)) invalid();
    keys.sort();
    emit('{');
    for (const [i, key] of keys.entries()) {
      if (i) emit(',');
      string(key);
      emit(':');
      visit(field(item, key), depth + 1);
    }
    emit('}');
  }
  visit(value, 0);
  return chunks.join('');
}

export function hashMail(obj) {
  try {
    return createHash('sha256').update(canonical(obj), 'utf8').digest('base64url');
  } catch {
    inputError();
  }
}

export function mailId() {
  return randomBytes(16).toString('base64url');
}

function identifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
}

export function checkRoute(input) {
  try {
    return checkedRoute(input);
  } catch {
    inputError();
  }
}

export function checkPacket(input) {
  try {
    const packet = copyFields(input, ['at', 'box', 'ct', 'enc', 'mid']);
    const { at, box, ct, enc, mid } = packet;
    if (!positive(at) || !isOwner(box) || !digestString(enc) || !identifier(mid)
        || typeof ct !== 'string' || ct.length < 23 || ct.length > Math.ceil(maxCipher * 4 / 3)) invalid();
    const bytes = Buffer.from(ct, 'base64url');
    if (bytes.length < 17 || bytes.length > maxCipher || bytes.toString('base64url') !== ct) invalid();
    return packet;
  } catch {
    inputError();
  }
}

function control(input) {
  requireObject(input);
  const action = field(input, 'action');
  let fields;
  if (action === 'reserve') fields = [...controlFields, 'until', 'x'];
  else if (action === 'pull') fields = controlFields;
  else if (action === 'ack' || action === 'discard') fields = ['action', 'at', 'box', 'digest', 'key', 'mid', 'nonce'];
  else invalid();
  const body = copyFields(input, fields);
  if (!isOwner(body.box) || !isOwner(body.key) || body.box === body.key
      || !positive(body.at) || !identifier(body.nonce)) invalid();
  if (action === 'reserve' && (!digestString(body.x) || !positive(body.until))) invalid();
  if ((action === 'ack' || action === 'discard') && (!identifier(body.mid) || !digestString(body.digest))) invalid();
  return body;
}

function receipt(input) {
  const body = copyFields(input, ['at', 'key', 'request', 'result']);
  if (!positive(body.at) || !isOwner(body.key) || !digestString(body.request)) invalid();
  requireObject(body.result);
  body.result = JSON.parse(canonical(body.result, maxResult));
  return body;
}

function letter(input) {
  const body = copyFields(input, letterFields);
  const { from, to, kind, mid, thread, at, until, text } = body;
  if (!['ask', 'accept', 'say', 'reject', 'stop'].includes(kind)
      || !isOwner(from) || !isOwner(to) || !identifier(mid) || !identifier(thread)
      || !positive(at) || !positive(until)) invalid();
  const basis = copyFields(body.basis, ['id', 'owner', 'signature', 'version']);
  if (!isId(basis.id) || !isOwner(basis.owner) || !positive(basis.version)
      || typeof basis.signature !== 'string' || !SIGNATURE.test(basis.signature)) invalid();
  body.basis = basis;
  body.reply = checkedRoute(body.reply);
  if (body.reply.box === from) invalid();
  checkedText(body.scope, 256);
  if (text !== '' || (kind !== 'reject' && kind !== 'stop')) checkedText(text, 4096);
  return body;
}

function payload(domain, body) {
  return Buffer.from('envoywork.mail.116.' + domain + '\n' + canonical(body));
}

function sign(domain, body, signer, privateKey) {
  return { body, signature: signBytes(body[signer], privateKey, payload(domain, body)) };
}

function verify(input, domain, check, signer) {
  const { body: raw, signature } = copyFields(input, ['body', 'signature']);
  const body = check(raw);
  authenticate(body[signer], signature, payload(domain, body));
  return { body, signature };
}

export function signControl(body, privateKey) {
  return sign('control', control(body), 'box', privateKey);
}

export function verifyControl(signed) {
  return verify(signed, 'control', control, 'box').body;
}

export function signReceipt(body, privateKey) {
  return sign('receipt', receipt(body), 'key', privateKey);
}

export function verifyReceipt(signed, key) {
  const { body } = verify(signed, 'receipt', receipt, 'key');
  if (body.key !== key) invalid();
  return body;
}

export function signLetter(body, privateKey) {
  return sign('letter', letter(body), 'from', privateKey);
}

export function verifyLetter(signed) {
  return verify(signed, 'letter', letter, 'from').body;
}

export function checkMail(input) {
  if (input && typeof input === 'object' && !types.isProxy(input) && Object.hasOwn(input, 'body')) {
    return verify(input, 'control', control, 'box');
  }
  try {
    requireObject(input);
    const action = field(input, 'action');
    if (action === 'put') {
      const { packet } = copyFields(input, ['action', 'packet']);
      return { action, packet: checkPacket(packet) };
    }
    if (action === 'status') {
      const status = copyFields(input, ['action', 'box', 'digest', 'mid']);
      if (!isOwner(status.box) || !digestString(status.digest) || !identifier(status.mid)) invalid();
      return status;
    }
    invalid();
  } catch {
    inputError();
  }
}

export function createEncryptionKey() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { x: publicKey.export({ format: 'jwk' }).x, privateKey };
}

function aad({ at, box, mid }) {
  return Buffer.from(canonical({ at, box, mid }));
}

export function sealLetter(signed, route) {
  const { box, x } = checkRoute(route);
  const checked = verify(signed, 'letter', letter, 'from');
  const { mid, at } = checked.body;
  const plaintext = Buffer.from(canonical(checked));
  try {
    const { privateKey } = generateKeyPairSync('x25519');
    const { enc, ct } = encrypt(privateKey, x, info, aad({ at, box, mid }), plaintext);
    return checkPacket({ at, box, ct, enc, mid });
  } catch {
    invalid();
  } finally {
    plaintext.fill(0);
  }
}

export function openLetter(input, privateKey) {
  const packet = checkPacket(input);
  let plaintext;
  try {
    plaintext = decrypt(privateKey, packet.enc, info, aad(packet), packet.ct);
    const signed = verify(JSON.parse(plaintext.toString('utf8')), 'letter', letter, 'from');
    if (signed.body.mid !== packet.mid || signed.body.at !== packet.at
        || !plaintext.equals(Buffer.from(canonical(signed)))) invalid();
    return signed;
  } catch {
    invalid();
  } finally {
    plaintext?.fill(0);
  }
}
