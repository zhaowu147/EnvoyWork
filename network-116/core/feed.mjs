// G6 signs a single view of one preconfigured witness. A page is evidence
// of progress, never a replacement for verifying an individual publication.
import { createHash, createPublicKey } from 'node:crypto';
import { types } from 'node:util';
import { verifyHead } from './index.mjs';
import {
  OWNER_PREFIX, authenticate, copyFields, digestString, field, invalid, isOwner,
  origin, positive, signBytes,
} from './wire.mjs';

const domain = 'envoywork.discovery.116.feed\n';
const lifetime = 30_000;
const retention = 65_536;
const limit = 32;
const kinds = new Set(['pending', 'confirmed', 'conflict', 'expired', 'withdrawn']);
const pinFields = ['node', 'pair', 'stamp', 'key'];
const requestFields = ['after', 'base', 'mode', 'nonce', 'pair', 'stamp'];
const pageFields = ['base', 'tip', 'next', 'more', 'reset', 'items'];
// Fixed, non-numeric ASCII keys. copyFields inserts them in byte order so
// JSON.stringify has exactly the same representation for every input order.
const bodyFields = [
  'after', 'at', 'base', 'items', 'key', 'mode', 'more', 'next',
  'node', 'nonce', 'pair', 'reset', 'stamp', 'tip', 'until', 'v',
];
const itemFields = ['expiresAt', 'fingerprint', 'kind', 'seq', 'token'];

function identifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
}

function position(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('base64url');
}

export function feedKey(privateKey) {
  try {
    if (types.isProxy(privateKey) || !types.isKeyObject(privateKey)
        || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') invalid();
    const publicKey = createPublicKey(privateKey).export({ format: 'jwk' });
    return OWNER_PREFIX + publicKey.x;
  } catch {
    invalid();
  }
}

export function feedItem(seq, kind, head) {
  if (!positive(seq) || !kinds.has(kind)) invalid();
  const signed = verifyHead(head);
  if ((kind === 'withdrawn') !== (signed.action === 'withdraw')
      || (kind === 'expired' && signed.expiresAt === null)) invalid();
  const confirmed = kind === 'confirmed';
  return {
    expiresAt: confirmed ? signed.expiresAt : null,
    fingerprint: confirmed ? digest(signed.signature) : null,
    kind, seq, token: digest(JSON.stringify([signed.pair, signed.owner, signed.id])),
  };
}

function checkedRequest(value) {
  const request = copyFields(value, requestFields);
  const { pair, stamp, nonce, mode, after, base } = request;
  if (!digestString(pair) || !identifier(stamp) || !identifier(nonce)
      || !position(after) || !position(base)) invalid();
  if (mode === 'delta') {
    if (base !== 0) invalid();
  } else if (mode === 'snapshot') {
    // Only the initial request can ask the witness to choose a baseline.
    if (after === 0 ? base !== 0 : after >= base) invalid();
  } else invalid();
  return request;
}

export function parseFeedRequest(value) {
  try {
    return checkedRequest(value);
  } catch {
    throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
  }
}

function context(pin, request) {
  const fixed = copyFields(pin, pinFields);
  const sent = checkedRequest(request);
  if (!origin(fixed.node) || !isOwner(fixed.key)
      || fixed.pair !== sent.pair || fixed.stamp !== sent.stamp) invalid();
  return { fixed, sent };
}

function checkedItem(value) {
  const item = copyFields(value, itemFields);
  const { seq, token, kind, fingerprint, expiresAt } = item;
  if (!positive(seq) || !digestString(token) || !kinds.has(kind)) invalid();
  if (kind === 'confirmed') {
    // A historical confirmation can expire while retained in the log.
    if (!digestString(fingerprint) || !(expiresAt === null || positive(expiresAt))) invalid();
  } else if (fingerprint !== null || expiresAt !== null) invalid();
  return item;
}

function checkedPage(sent, value) {
  const { after, mode } = sent;
  const snapshot = mode === 'snapshot';
  const { base, tip, next, more, reset, items } = value;
  if (!position(base) || !position(tip) || !position(next)
      || typeof more !== 'boolean' || typeof reset !== 'boolean'
      || after > tip || base > tip || base !== (snapshot && sent.base === 0 ? tip : sent.base)) invalid();
  if (types.isProxy(items) || !Array.isArray(items) || items.length > limit
      || Object.getPrototypeOf(items) !== Array.prototype
      || Reflect.ownKeys(items).length !== items.length + 1) invalid();

  // A snapshot must be able to catch up from its base, not its scan cursor.
  const behind = tip - (snapshot ? base : after);
  if (reset !== (behind > retention)) invalid();
  if (reset) {
    if (items.length || more || next !== after) invalid();
    return [];
  }

  const result = [];
  const blocked = new Set();
  let last = after;
  for (let i = 0; i < items.length; i++) {
    const item = checkedItem(field(items, i));
    if (blocked.has(item.token)) invalid();
    // Only the last state per token appears in a snapshot. An event stream
    // can change the same token repeatedly until a terminal withdrawal.
    if (snapshot || item.kind === 'withdrawn') blocked.add(item.token);
    if (item.seq <= last || item.seq > (snapshot ? base : tip)
        || (!snapshot && item.seq !== last + 1)) invalid();
    result.push(item);
    last = item.seq;
  }

  if (!snapshot) {
    if (result.length !== Math.min(limit, behind) || next !== last || more !== (last < tip)) invalid();
  } else if (more) {
    if (result.length !== limit || next !== last || last >= base) invalid();
  } else {
    // Only changes after the baseline can move its final state out of view.
    if (next !== base || (tip === base && last !== base)) invalid();
  }
  return result;
}

function payload(body) {
  return Buffer.from(domain + JSON.stringify(body), 'utf8');
}

export function signFeed(pin, privateKey, request, page, at) {
  const { fixed, sent } = context(pin, request);
  if (!positive(at) || !positive(at + lifetime)) invalid();
  const window = copyFields(page, pageFields);
  const items = checkedPage(sent, window);
  const body = copyFields({
    ...fixed, after: sent.after, nonce: sent.nonce, mode: sent.mode,
    ...window, items, v: 8, at, until: at + lifetime,
  }, bodyFields);
  return { body, signature: signBytes(fixed.key, privateKey, payload(body)) };
}

export function verifyFeed(pin, request, signed, now = Date.now()) {
  const { fixed, sent } = context(pin, request);
  const { body: input, signature } = copyFields(signed, ['body', 'signature']);
  const body = copyFields(input, bodyFields);
  if (body.v !== 8 || pinFields.some(name => body[name] !== fixed[name])
      || body.nonce !== sent.nonce || body.mode !== sent.mode || body.after !== sent.after
      || !position(body.after) || !positive(now) || !positive(body.at) || !positive(body.until)
      || body.until !== body.at + lifetime || body.at - now > 2000 || body.until <= now) invalid();
  body.items = checkedPage(sent, body);
  authenticate(fixed.key, signature, payload(body));
  return body;
}
