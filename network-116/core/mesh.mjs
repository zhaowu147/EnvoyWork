// Signed capability cards and public changes only. The caller pins identities,
// limits discovery and checks each candidate against its original pair.
import { types } from 'node:util';
import { verifyHead, verifyPost } from './index.mjs';
import {
  authenticate, copyFields, field, invalid, isOwner, origin, positive, requireObject, signBytes,
} from './wire.mjs';

// Only for a caught-up neighbor's withdrawal poll on POST /v6/changes.
export const MESH_WAIT_MS = 30_000;
export const MESH_WAIT_PREFERENCE = `wait=${MESH_WAIT_MS / 1000}`;

const domain = 'envoywork.discovery.116.mesh.card\n';
const keys = ['at', 'epoch', 'key', 'mailKey', 'neighbors', 'node', 'peer', 'until', 'v'];
const epochPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const maxLifetime = 300_000;
const skew = 30_000;

function array(value, min, max) {
  if (types.isProxy(value) || !Array.isArray(value) || value.length < min || value.length > max
      || Object.getPrototypeOf(value) !== Array.prototype
      || Reflect.ownKeys(value).length !== value.length + 1) invalid();
}

function card(input) {
  const body = copyFields(input, keys);
  const { at, epoch, key, mailKey, neighbors, node, peer, until, v } = body;
  if (v !== 1 || !origin(node) || !isOwner(key)
      || (peer !== null && (!origin(peer) || peer === node))
      || (mailKey !== null && (!isOwner(mailKey) || mailKey === key))
      || typeof epoch !== 'string' || !epochPattern.test(epoch)
      || !positive(at) || !positive(until) || until <= at || until - at > maxLifetime) invalid();

  array(neighbors, 0, 8);
  body.neighbors = [];
  for (let i = 0; i < neighbors.length; i++) {
    const neighbor = field(neighbors, i);
    if (!origin(neighbor) || node === neighbor || body.neighbors.includes(neighbor)) invalid();
    body.neighbors.push(neighbor);
  }
  return body;
}

function payload(body) {
  return Buffer.from(domain + JSON.stringify(body), 'utf8');
}

export function signCard(input, privateKey) {
  const body = card(input);
  return { body, signature: signBytes(body.key, privateKey, payload(body)) };
}

export function verifyCard(signed, node, now = Date.now()) {
  const { body: input, signature } = copyFields(signed, ['body', 'signature']);
  const body = card(input);
  if (body.node !== node || !Number.isSafeInteger(now) || now < 0
      || body.at - now > skew || body.until <= now) invalid();
  authenticate(body.key, signature, payload(body));
  return body;
}

function publication(input) {
  const head = verifyHead(input);
  if (head.action !== 'publish') invalid();
  return head;
}

// Preserve proof order. The index associates its stored digest with the first
// head. Two expired heads can still prove conflicting publications.
function conflict(list) {
  array(list, 2, 2);
  const a = publication(field(list, 0));
  const b = publication(field(list, 1));
  if (a.pair !== b.pair || a.owner !== b.owner || a.id !== b.id
      || a.version !== b.version || a.digest === b.digest) invalid();
  return { conflict: [a, b] };
}

export function verifyMeshItem(item, lane, now = Date.now()) {
  if ((lane !== 'state' && lane !== 'withdraw') || !Number.isSafeInteger(now) || now < 0) invalid();
  requireObject(item);
  if (Reflect.ownKeys(item).length !== 1) invalid();
  if (Object.hasOwn(item, 'record')) {
    const record = field(item, 'record');
    const body = verifyPost(record);
    if (!Object.hasOwn(body, 'pair') || (body.action === 'withdraw') !== (lane === 'withdraw')) invalid();
    if (body.action === 'publish' && body.expiresAt !== null && body.expiresAt <= now) invalid();
    return { record: { body, signature: record.signature } };
  }
  if (lane !== 'state') invalid();
  if (Object.hasOwn(item, 'expired')) {
    const head = publication(field(item, 'expired'));
    if (head.expiresAt === null || head.expiresAt > now) invalid();
    return { expired: head };
  }
  return conflict(field(item, 'conflict'));
}
