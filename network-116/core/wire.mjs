// Shared canonical fields for discovery and mail. No I/O or implicit identity.
import { createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { types } from 'node:util';

export const OWNER_PREFIX = 'ew1:';
export const ID = /^[A-Za-z0-9_-]{1,80}$/;
// The final base64url character can only contain the remaining 4 or 2 data
// bits. Enforce the zero padding bits even with permissive platform decoders.
export const OWNER = /^ew1:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const DIGEST = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const SIGNATURE = /^[A-Za-z0-9_-]{85}[AQgw]$/;

export function isOwner(value) {
  return typeof value === 'string' && OWNER.test(value);
}

export function isId(value) {
  return typeof value === 'string' && ID.test(value);
}

export function origin(value) {
  if (typeof value !== 'string' || value.length > 1024 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin !== value || url.port === '0' || url.hostname.length > 253) return false;
  const local = url.hostname === 'localhost' || url.hostname === '[::1]'
    || (isIPv4(url.hostname) && url.hostname.startsWith('127.'));
  return url.protocol === 'https:' || (local && url.protocol === 'http:');
}

export function objectSchema(properties) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties).sort(),
    additionalProperties: false,
  };
}

export const positiveInteger = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export function invalid() {
  const error = new Error('INVALID_RECORD');
  error.code = 'INVALID_RECORD';
  throw error;
}

export function requireObject(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
}

// Only accept own JSON data. In-process callers must not have a getter that
// presents one value to validation and another to the signer or the directory.
export function field(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

export function copyFields(value, keys) {
  requireObject(value);
  if (Reflect.ownKeys(value).length !== keys.length) invalid();
  const copy = {};
  for (const key of keys) copy[key] = field(value, key);
  return copy;
}

export function checkedText(value, maxBytes) {
  if (typeof value !== 'string' || value.length > maxBytes || !value.isWellFormed()
      || !value.trim() || Buffer.byteLength(value, 'utf8') > maxBytes) invalid();
  return value;
}

export function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function digestString(value) {
  return typeof value === 'string' && DIGEST.test(value);
}

export function authenticate(owner, signature, bytes) {
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) invalid();
  const x = owner.slice(OWNER_PREFIX.length);
  let valid;
  try {
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x } });
    valid = edVerify(null, bytes, key, Buffer.from(signature, 'base64url'));
  } catch {
    // Never return key parser or provider diagnostics to a remote caller.
    invalid();
  }
  if (!valid) invalid();
}

export function signBytes(owner, privateKey, bytes) {
  try {
    if (types.isProxy(privateKey) || !types.isKeyObject(privateKey)
        || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') invalid();
    const key = createPublicKey(privateKey).export({ format: 'jwk' });
    if (OWNER_PREFIX + key.x !== owner) invalid();
    return edSign(null, bytes, privateKey).toString('base64url');
  } catch {
    invalid();
  }
}

const address = { type: 'string', pattern: OWNER.source };
const site = objectSchema({
  key: address,
  node: { type: 'string', maxLength: 1024, description: 'Canonical HTTPS origin or loopback HTTP origin.' },
});

export const routeSchema = objectSchema({
  box: address,
  sites: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: site },
  until: positiveInteger,
  v: { type: 'integer', const: 1 },
  x: { type: 'string', pattern: DIGEST.source },
});

export function checkedRoute(input) {
  const route = copyFields(input, routeSchema.required);
  const { box, sites, until, v, x } = route;
  if (v !== 1 || !isOwner(box) || !positive(until) || !digestString(x)
      || types.isProxy(sites) || !Array.isArray(sites) || sites.length < 1 || sites.length > 2
      || Object.getPrototypeOf(sites) !== Array.prototype
      || Reflect.ownKeys(sites).length !== sites.length + 1) invalid();
  route.sites = [];
  for (let i = 0; i < sites.length; i++) {
    const entry = copyFields(field(sites, i), site.required);
    if (!origin(entry.node) || !isOwner(entry.key) || entry.key === box
        || entry.node === route.sites[0]?.node || entry.key === route.sites[0]?.key) invalid();
    route.sites.push(entry);
  }
  return route;
}
