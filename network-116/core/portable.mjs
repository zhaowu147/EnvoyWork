// The author signs a portable head. No carrier, pair or contact capability
// participates in the signature. Keys below are in canonical ASCII order.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import {
  authenticate, checkedText, copyFields, digestString, field, invalid, isId,
  isOwner, positive, requireObject, signBytes,
} from './wire.mjs';

const domain = 'envoywork.discovery.116.portable\n';
const publishKeys = [
  'action', 'audience', 'contact', 'expiresAt', 'id', 'keywords', 'owner', 'portable', 'text', 'version',
];
const withdrawKeys = ['action', 'id', 'owner', 'portable', 'version'];
const headKeys = ['action', 'digest', 'expiresAt', 'id', 'owner', 'portable', 'version', 'signature'];

function checkArray(value, min, max) {
  if (types.isProxy(value) || !Array.isArray(value) || value.length < min || value.length > max
      || Object.getPrototypeOf(value) !== Array.prototype
      || Reflect.ownKeys(value).length !== value.length + 1) invalid();
}

function checkIdentity({ owner, id, portable, version }) {
  if (!isOwner(owner) || !isId(id) || portable !== 1 || !positive(version)) invalid();
}

function checkedBody(input) {
  requireObject(input);
  const action = field(input, 'action');
  if (action !== 'publish' && action !== 'withdraw') invalid();
  const body = copyFields(input, action === 'publish' ? publishKeys : withdrawKeys);
  checkIdentity(body);
  if (action === 'withdraw') return body;
  const { audience, contact, expiresAt, text, keywords } = body;
  if (audience !== 'public' || contact !== false || (expiresAt !== null && !positive(expiresAt))) invalid();
  checkedText(text, 4096);
  checkArray(keywords, 0, 16);
  body.keywords = [];
  for (let i = 0; i < keywords.length; i++) {
    body.keywords.push(checkedText(field(keywords, i), 96));
  }
  return body;
}

function digestOf(body) {
  return createHash('sha256').update(JSON.stringify(body), 'utf8').digest('base64url');
}

function unsignedHead(body) {
  const { action, expiresAt = null, id, owner, portable, version } = body;
  return { action, digest: digestOf(body), expiresAt, id, owner, portable, version };
}

function payload(head) {
  return Buffer.from(domain + JSON.stringify(head), 'utf8');
}

export function signPortable(input, privateKey) {
  const body = checkedBody(input);
  const signature = signBytes(body.owner, privateKey, payload(unsignedHead(body)));
  return { body, signature };
}

function checkedRecord(record) {
  const { body: input, signature } = copyFields(record, ['body', 'signature']);
  const body = checkedBody(input);
  const head = unsignedHead(body);
  authenticate(body.owner, signature, payload(head));
  return { body, head, signature };
}

export function verifyPortable(record) {
  return checkedRecord(record).body;
}

export function portableHead(record) {
  const { head, signature } = checkedRecord(record);
  return { ...head, signature };
}

export function verifyPortableHead(input) {
  const { signature, ...head } = copyFields(input, headKeys);
  checkIdentity(head);
  const { action, digest, expiresAt, id, owner, portable, version } = head;
  if (!digestString(digest)) invalid();
  if (action === 'withdraw') {
    if (expiresAt !== null || digest !== digestOf({ action, id, owner, portable, version })) invalid();
  } else if (action !== 'publish' || (expiresAt !== null && !positive(expiresAt))) invalid();
  authenticate(owner, signature, payload(head));
  return { ...head, signature };
}

function publication(head) {
  const checked = verifyPortableHead(head);
  if (checked.action !== 'publish') invalid();
  return checked;
}

export function verifyPortableItem(item, lane, now = Date.now()) {
  if ((lane !== 'state' && lane !== 'withdraw') || !Number.isSafeInteger(now) || now < 0) invalid();
  requireObject(item);
  if (Reflect.ownKeys(item).length !== 1) invalid();
  if (Object.hasOwn(item, 'record')) {
    const { body, signature } = checkedRecord(field(item, 'record'));
    if ((body.action === 'withdraw') !== (lane === 'withdraw')) invalid();
    if (body.action === 'publish' && body.expiresAt !== null && body.expiresAt <= now) invalid();
    return { record: { body, signature } };
  }
  if (lane !== 'state') invalid();
  if (Object.hasOwn(item, 'expired')) {
    const expired = publication(field(item, 'expired'));
    if (expired.expiresAt === null || expired.expiresAt > now) invalid();
    return { expired };
  }
  // Two signed heads can still prove a conflict after the content expires.
  const list = field(item, 'conflict');
  checkArray(list, 2, 2);
  const a = publication(field(list, 0));
  const b = publication(field(list, 1));
  if (a.owner !== b.owner || a.id !== b.id || a.version !== b.version || a.digest === b.digest) invalid();
  return { conflict: [a, b] };
}
