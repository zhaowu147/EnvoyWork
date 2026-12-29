// Synchronous service boundary. Authorization, role checks and replay handling
// stay in the store and must run against current state after verification.
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { types } from 'node:util';
import { signingInput } from './client.mjs';

export { isAddress } from './client.mjs';

function fail(code = 'INVALID') {
  throw Object.assign(new Error(code), { code });
}

export function verify(packet, provider, now = Date.now()) {
  let checked;
  try {
    if (types.isProxy(packet)) fail();
    const action = Object.getOwnPropertyDescriptor(packet, 'action')?.value;
    if (types.isProxy(action)) fail();
    const files = Object.getOwnPropertyDescriptor(action, 'files')?.value;
    if (types.isProxy(files) || types.isProxy(Object.getOwnPropertyDescriptor(action, 'evidence')?.value)
      || types.isProxy(Object.getOwnPropertyDescriptor(action, 'seqs')?.value)) fail();
    if (Array.isArray(files)) {
      if (files.length > 24) fail();
      for (let i = 0; i < files.length; i++) {
        if (types.isProxy(Object.getOwnPropertyDescriptor(files, i)?.value)) fail();
      }
    }
    checked = signingInput(packet, true);
    const { body, bytes, signature } = checked;
    if (body.provider !== provider || !Number.isSafeInteger(now) || now < 0) fail();
    const key = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: body.actor.slice('trade1_'.length) },
    });
    if (!verifySignature(null, bytes, key, Buffer.from(signature, 'base64url'))) fail();
  } catch {
    // Never forward provider diagnostics or any part of a signed request.
    fail();
  }
  const { body, signature } = checked;
  if (Math.abs(body.at - now) > 300_000) fail('EXPIRED');
  return { ...body, signature };
}

// Decode a bounded JSON document before fields can be overwritten or numbers
// rounded. JSON.parse handles only individual quoted tokens in this parser.
export function parseJSON(text) {
  const limit = 2 * 1024 * 1024;
  if (typeof text !== 'string' || text.length > limit || Buffer.byteLength(text) > limit) fail();
  let pos = 0;
  let values = 0;
  const whitespace = /[ \t\r\n]*/y;
  const atom = /true|false|null|-?(?:0|[1-9][0-9]*)/y;

  function skip() {
    whitespace.lastIndex = pos;
    whitespace.test(text);
    pos = whitespace.lastIndex;
  }

  function take(character) {
    if (text[pos] !== character) return false;
    pos++;
    return true;
  }

  function string() {
    const start = pos;
    if (!take('"')) fail();
    while (pos < text.length) {
      if (take('"')) {
        const result = JSON.parse(text.slice(start, pos));
        if (!result.isWellFormed()) fail();
        return result;
      }
      if (text[pos] === '\\') pos++;
      pos++;
    }
    fail();
  }

  function read(depth) {
    if (depth > 32 || ++values > 32_768) fail('LIMIT');
    skip();
    if (text[pos] === '"') return string();
    if (take('{')) {
      const fields = new Map();
      skip();
      if (take('}')) return {};
      do {
        skip();
        const key = string();
        if (fields.has(key)) fail();
        skip();
        if (!take(':')) fail();
        fields.set(key, read(depth + 1));
        skip();
      } while (take(','));
      if (!take('}')) fail();
      return Object.fromEntries(fields);
    }
    if (take('[')) {
      const array = [];
      skip();
      if (take(']')) return array;
      do {
        array.push(read(depth + 1));
        skip();
      } while (take(','));
      if (!take(']')) fail();
      return array;
    }
    atom.lastIndex = pos;
    const token = atom.exec(text)?.[0];
    if (token === undefined || token === '-0') fail();
    pos = atom.lastIndex;
    const value = JSON.parse(token);
    if (typeof value === 'number' && !Number.isSafeInteger(value)) fail();
    return value;
  }

  try {
    const result = read(0);
    skip();
    if (pos !== text.length) fail();
    return result;
  } catch (error) {
    fail(error?.code === 'LIMIT' ? 'LIMIT' : 'INVALID');
  }
}
