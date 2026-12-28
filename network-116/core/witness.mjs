// Shared v7 wire objects. Routing permission and durable bindings belong to
// the caller. A signed head can be valid even when it must not be displayed.
import { randomBytes } from 'node:crypto';
import { verifyHead } from './index.mjs';
import { copyFields, digestString, isId, isOwner, origin } from './wire.mjs';

const token = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const keyFields = ['pair', 'owner', 'id'];
const readFields = ['nonce', 'stamp', ...keyFields];

function unavailable() {
  throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
}

function validToken(value) {
  return typeof value === 'string' && token.test(value);
}

function checkedKey(value) {
  if (!digestString(value.pair) || !isOwner(value.owner) || !isId(value.id)) unavailable();
  return value;
}

function request(path, value) {
  let input;
  switch (path) {
    case '/v7/observe':
      input = copyFields(value, ['nonce', 'stamp', 'head']);
      break;
    case '/v7/check':
    case '/v7/refresh':
      input = checkedKey(copyFields(value, readFields));
      break;
    case '/v7/head':
      input = checkedKey(copyFields(value, [...readFields, 'witness']));
      if (!origin(input.witness)) unavailable();
      break;
    default:
      unavailable();
  }
  if (!validToken(input.nonce) || !validToken(input.stamp)) unavailable();
  if (path === '/v7/observe') input.head = verifyHead(input.head);
  return input;
}

export function parseWitnessRequest(path, value) {
  try {
    return request(path, value);
  } catch {
    unavailable();
  }
}

// Take detached snapshots before the first await. The pin is never accepted
// from a response, and an input object cannot override the fresh challenge.
export function prepareWitnessRequest(path, pin, subject, site) {
  try {
    const { node, stamp } = copyFields(pin, ['node', 'stamp']);
    if (!origin(node) || !validToken(stamp)) unavailable();
    const nonce = randomBytes(16).toString('base64url');
    const body = { nonce, stamp };
    let target = node;
    if (path === '/v7/observe') {
      body.head = subject;
    } else {
      Object.assign(body, copyFields(subject, keyFields));
      if (path === '/v7/head') {
        if (!origin(site) || site === node) unavailable();
        target = site;
        body.witness = node;
      }
    }
    return { target, body: request(path, body) };
  } catch {
    unavailable();
  }
}

// The second argument is the previously prepared, private request snapshot.
export function parseWitnessResponse(path, sent, value) {
  try {
    const observing = path === '/v7/observe';
    const result = copyFields(value, ['nonce', 'stamp', observing ? 'ok' : 'head']);
    if (result.nonce !== sent.nonce || result.stamp !== sent.stamp) unavailable();
    if (observing) {
      if (result.ok !== true) unavailable();
      return true;
    }
    if (!['/v7/check', '/v7/refresh', '/v7/head'].includes(path)) unavailable();
    if (result.head === null) return null;
    const head = verifyHead(result.head);
    if (keyFields.some(name => head[name] !== sent[name])) unavailable();
    return head;
  } catch {
    unavailable();
  }
}
