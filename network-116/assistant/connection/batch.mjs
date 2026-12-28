// Single and batch reads share the same key format and status checks.
import { types } from 'node:util';
import { isId, isOwner, verifyPost } from '../../core/index.mjs';
import { copyFields, field } from '../../core/wire.mjs';
import { Failure, check, exact } from './wire.mjs';

const maxKeys = 5;

export function supportsBatch(info) {
  return info.phase === 3 && exact(info.batchRead, ['version', 'max'])
    && info.batchRead.version === 1 && info.batchRead.max === maxKeys;
}

function readKey(input) {
  const key = copyFields(input, ['owner', 'id']);
  check(isOwner(key.owner) && isId(key.id), 'INVALID_INPUT');
  return key;
}

// Take an unaliased snapshot before a possible asynchronous renewal.
export function prepareRead(input, batch) {
  try {
    if (!batch) return readKey(input);
    const { keys } = copyFields(input, ['keys']);
    check(!types.isProxy(keys) && Array.isArray(keys) && keys.length >= 1 && keys.length <= maxKeys
      && Object.getPrototypeOf(keys) === Array.prototype
      && Reflect.ownKeys(keys).length === keys.length + 1, 'INVALID_INPUT');
    const seen = new Set();
    const snapshot = [];
    for (let i = 0; i < keys.length; i++) {
      const key = readKey(field(keys, i));
      const label = key.owner + '/' + key.id;
      check(!seen.has(label), 'INVALID_INPUT');
      seen.add(label);
      snapshot.push(key);
    }
    return { keys: snapshot };
  } catch {
    throw new Failure('INVALID_INPUT');
  }
}

function verifyState({ owner, id }, { status, record }, pair) {
  if (status === 'active' || status === 'withdrawn') {
    const body = verifyPost(record);
    check(body.owner === owner && body.id === id && body.pair === pair);
    check(body.action === (status === 'active' ? 'publish' : 'withdraw'));
    if (status === 'active') check(body.expiresAt === null || body.expiresAt > Date.now());
  } else {
    check(['conflict', 'expired', 'missing'].includes(status) && record === null);
  }
}

export function verifyRead(input, value, pair, batch) {
  if (!batch) {
    check(exact(value, ['scope', 'status', 'record']));
    return verifyState(input, value, pair);
  }
  check(pair && exact(value, ['scope', 'items']) && Array.isArray(value.items)
    && value.items.length === input.keys.length);
  for (const [i, key] of input.keys.entries()) {
    const item = value.items[i];
    check(exact(item, ['owner', 'id', 'status', 'record'])
      && item.owner === key.owner && item.id === key.id);
    verifyState(key, item, pair);
  }
}
