// EnvoyWork 116 public records. No I/O, identity store or node permits.
// Address and key handling adapt legacy network/src/{auth,client-identity}.mjs.
// The fixed fields below replace the general serializer from network/src/wire.mjs.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { types } from 'node:util';
import {
  OWNER_PREFIX, OWNER, ID, SIGNATURE, DIGEST, positiveInteger, objectSchema, routeSchema,
  isOwner, isId, origin, positive, digestString, invalid, requireObject, field, copyFields,
  checkedText, checkedRoute, signBytes, authenticate,
} from './wire.mjs';

export { isOwner, isId };

const DOMAIN = 'envoywork.discovery.116.post\n';
const PAIR_DOMAIN = 'envoywork.discovery.116.pair\n';
const TEXT_BYTES = 4096;
const KEYWORD_BYTES = 96;
const MAX_KEYWORDS = 16;

function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('base64url');
}

export function pairId(a, b) {
  if (a === b || !origin(a) || !origin(b)) {
    throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
  }
  return digestOf([a, b].sort());
}

function textSchema(maxBytes) {
  // JSON Schema counts code points. The byte check in checkedText is authoritative.
  return {
    type: 'string',
    minLength: 1,
    maxLength: maxBytes,
    pattern: '\\S',
    description: `Nonblank text, at most ${maxBytes} UTF-8 bytes.`,
  };
}

const identity = {
  owner: { type: 'string', pattern: OWNER.source },
  id: { type: 'string', pattern: ID.source },
  version: positiveInteger,
};

function contactSchema(maxItems) {
  const { sites, ...other } = routeSchema.properties;
  const route = objectSchema({ ...other, sites: { ...sites, maxItems } });
  return { oneOf: [{ type: 'boolean', const: false }, route] };
}

const publish = objectSchema({
  action: { type: 'string', const: 'publish' },
  ...identity,
  text: textSchema(TEXT_BYTES),
  keywords: { type: 'array', maxItems: MAX_KEYWORDS, items: textSchema(KEYWORD_BYTES) },
  audience: { type: 'string', const: 'public' },
  expiresAt: { anyOf: [positiveInteger, { type: 'null' }] },
  contact: contactSchema(1),
});
const withdraw = objectSchema({
  action: { type: 'string', const: 'withdraw' },
  ...identity,
});

function freezeSchema(schema) {
  if (schema && typeof schema === 'object' && !Object.isFrozen(schema)) {
    for (const value of Object.values(schema)) freezeSchema(value);
    Object.freeze(schema);
  }
  return schema;
}

// The verifier reuses the exact key sets. Consumers cannot mutate them.
export const POST_SCHEMA = freezeSchema(objectSchema({
  body: { type: 'object', oneOf: [publish, withdraw] },
  signature: { type: 'string', pattern: SIGNATURE.source },
}));

const pair = { type: 'string', pattern: DIGEST.source };
const pairPublish = objectSchema({ ...publish.properties, contact: contactSchema(2), pair });
const pairWithdraw = objectSchema({ ...withdraw.properties, pair });
export const PAIR_POST_SCHEMA = freezeSchema(objectSchema({
  body: { type: 'object', oneOf: [pairPublish, pairWithdraw] },
  signature: POST_SCHEMA.properties.signature,
}));
const HEAD_KEYS = ['action', 'digest', 'expiresAt', 'id', 'owner', 'pair', 'version', 'signature'];

function copyKeywords(words) {
  if (types.isProxy(words) || !Array.isArray(words) || words.length > MAX_KEYWORDS
      || Object.getPrototypeOf(words) !== Array.prototype
      || Reflect.ownKeys(words).length !== words.length + 1) invalid();
  const copy = [];
  for (let index = 0; index < words.length; index++) {
    copy.push(checkedText(field(words, index), KEYWORD_BYTES));
  }
  return copy;
}

function checkedBody(input) {
  requireObject(input);
  const action = field(input, 'action');
  if (action !== 'publish' && action !== 'withdraw') invalid();

  // All keys are fixed, nonnumeric ASCII. Inserting them in byte order makes
  // JSON.stringify canonical here. checkedRoute orders nested keys too.
  const paired = Object.hasOwn(input, 'pair');
  const schema = action === 'publish' ? (paired ? pairPublish : publish)
    : (paired ? pairWithdraw : withdraw);
  const body = copyFields(input, schema.required);
  if (paired && !digestString(body.pair)) invalid();
  if (!isOwner(body.owner) || !isId(body.id) || !positive(body.version)) invalid();

  if (action === 'publish') {
    if (body.audience !== 'public') invalid();
    if (body.contact !== false) {
      body.contact = checkedRoute(body.contact);
      const { box, sites } = body.contact;
      if (body.owner === box) invalid();
      if (sites.length === 2 && (!paired || pairId(sites[0].node, sites[1].node) !== body.pair)) invalid();
    }
    if (body.expiresAt !== null && !positive(body.expiresAt)) invalid();
    checkedText(body.text, TEXT_BYTES);
    body.keywords = copyKeywords(body.keywords);
  }
  return body;
}

function unsignedHead(body) {
  const { action, expiresAt = null, id, owner, pair, version } = body;
  return { action, digest: digestOf(body), expiresAt, id, owner, pair, version };
}

function payload(body, head) {
  return Buffer.from(head ? PAIR_DOMAIN + JSON.stringify(head) : DOMAIN + JSON.stringify(body), 'utf8');
}

function verifyRecord(record) {
  const { body: input, signature } = copyFields(record, POST_SCHEMA.required);
  const body = checkedBody(input);
  const head = Object.hasOwn(body, 'pair') ? unsignedHead(body) : null;
  authenticate(body.owner, signature, payload(body, head));
  return { body, head, signature };
}

export function verifyPost(record) {
  return verifyRecord(record).body;
}

export function toHead(record) {
  const { head, signature } = verifyRecord(record);
  if (!head) invalid();
  return { ...head, signature };
}

export function verifyHead(input) {
  const { signature, ...head } = copyFields(input, HEAD_KEYS);
  const { action, digest, expiresAt, id, owner, pair, version } = head;
  if (!isOwner(owner) || !isId(id) || !positive(version)
      || !digestString(pair) || !digestString(digest)) invalid();
  if (action === 'withdraw') {
    // A withdrawal is fully reconstructible, so even a signed arbitrary
    // digest is insufficient. A publish head alone never supplies content.
    if (expiresAt !== null || digestOf({ action, id, owner, pair, version }) !== digest) invalid();
  } else if (action !== 'publish' || (expiresAt !== null && !positive(expiresAt))) invalid();
  authenticate(owner, signature, payload(null, head));
  return { ...head, signature };
}

// Assistant-controlled tools only. Importing this module creates no key.
export function createOwner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const owner = OWNER_PREFIX + publicKey.export({ format: 'jwk' }).x;
  return { owner, privateKey };
}

export function signPost(input, privateKey) {
  const body = checkedBody(input);
  const head = Object.hasOwn(body, 'pair') ? unsignedHead(body) : null;
  const signature = signBytes(body.owner, privateKey, payload(body, head));
  return { body, signature };
}
