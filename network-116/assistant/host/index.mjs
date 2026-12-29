// Optional, local capability for a trusted assistant. No transport or remote tools.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { types } from 'node:util';
import { createOwner, isId, isOwner, signPost } from '../../core/index.mjs';
import { signLetter } from '../../core/mail.mjs';
import { signPortable } from '../../core/portable.mjs';
import { encode, ensure, maxRows, openStore, origin, protect } from './store.mjs';

function digest(node, id, revision, payload) {
  return createHash('sha256').update(JSON.stringify([node, id, revision])).update(payload).digest();
}

function decode(row) {
  const { node, id, revision, payload } = row;
  ensure(origin(node) && isId(id) && Number.isSafeInteger(revision) && revision > 0);
  ensure(digest(node, id, revision, payload).equals(row.digest));
  const value = JSON.parse(payload);
  ensure(value && typeof value === 'object' && !Array.isArray(value));
  return { revision, value };
}

function lookup(sql, node, id) {
  ensure(origin(node) && isId(id), 'INVALID_INPUT');
  const row = sql('SELECT * FROM operations WHERE node=? AND id=?').get(node, id);
  return row ? decode(row) : null;
}

function put(sql, node, id, revision, value) {
  ensure(Number.isSafeInteger(revision) && revision >= 0, 'INVALID_INPUT');
  const current = lookup(sql, node, id);
  ensure(revision === (current?.revision ?? 0), 'CONFLICT');
  ensure(revision < Number.MAX_SAFE_INTEGER, 'CAPACITY');
  const payload = encode(value);
  const next = revision + 1;
  const hash = digest(node, id, next, payload);
  if (!current) {
    const count = sql('UPDATE identity SET total=total+1 WHERE singleton=1 AND total<?').run(maxRows);
    ensure(count.changes === 1, 'CAPACITY');
    sql('INSERT INTO operations VALUES(?,?,?,?,?)').run(node, id, next, payload, hash);
  } else {
    const result = sql(`UPDATE operations SET revision=?,payload=?,digest=?
      WHERE node=? AND id=? AND revision=?`).run(next, payload, hash, node, id, revision);
    ensure(result.changes === 1, 'CONFLICT');
  }
  return { revision: next, value: JSON.parse(payload) };
}

function loadOwner(sql, known) {
  const row = sql(`SELECT state,owner,secret FROM identity
    LEFT JOIN signer USING(singleton) WHERE singleton=1`).get();
  ensure(row);
  try {
    if (row.state === 'new') {
      ensure(!known && row.owner === null && row.secret === null);
      return null;
    }
    ensure(row.state === 'ready' && isOwner(row.owner) && (!known || row.owner === known));
    const privateKey = createPrivateKey({ key: row.secret, format: 'der', type: 'pkcs8' });
    ensure(privateKey.asymmetricKeyType === 'ed25519');
    const pub = createPublicKey(privateKey).export({ format: 'jwk' });
    ensure('ew1:' + pub.x === row.owner);
    return { owner: row.owner, privateKey };
  } finally {
    row.secret?.fill(0);
  }
}

function initializeOwner(sql) {
  const { owner, privateKey } = createOwner();
  const secret = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    sql('INSERT INTO signer VALUES(1,?)').run(secret);
    const result = sql(`UPDATE identity SET state='ready',owner=?
      WHERE singleton=1 AND state='new'`).run(owner);
    ensure(result.changes === 1);
    return owner;
  } finally {
    secret.fill(0);
  }
}

function attach(store) {
  let known = store.transaction(false, sql => {
    const owner = loadOwner(sql)?.owner;
    const { total } = sql('SELECT total FROM identity WHERE singleton=1').get();
    let count = 0;
    for (const row of sql('SELECT * FROM operations').iterate()) {
      ensure(++count <= maxRows);
      decode(row);
    }
    ensure(count === total);
    return owner;
  });

  function read(operation) {
    return protect(() => store.transaction(false, operation));
  }

  function signPublic(body, signer) {
    return read(sql => {
      const pair = loadOwner(sql, known);
      ensure(pair, 'NO_OWNER');
      ensure(body && !types.isProxy(body), 'INVALID_RECORD');
      const expiry = Object.getOwnPropertyDescriptor(body, 'expiresAt')?.value;
      ensure(typeof expiry !== 'number' || expiry > Date.now(), 'INVALID_RECORD');
      try {
        return signer(body, pair.privateKey);
      } catch {
        ensure(false, 'INVALID_RECORD');
      }
    });
  }

  return Object.freeze({
    identity() {
      known = read(sql => loadOwner(sql, known)?.owner);
      return known ? { state: 'ready', owner: known } : { state: 'new' };
    },
    ensureOwner() {
      known = protect(() => store.transaction(true, sql =>
        loadOwner(sql, known)?.owner ?? initializeOwner(sql)));
      return known;
    },
    sign(body) {
      return signPublic(body, signPost);
    },
    signPortable(body) {
      return signPublic(body, signPortable);
    },
    signLetter(body) {
      return read(sql => {
        const pair = loadOwner(sql, known);
        ensure(pair, 'NO_OWNER');
        try {
          return signLetter(body, pair.privateKey);
        } catch {
          ensure(false, 'INVALID_RECORD');
        }
      });
    },
    get(node, id) {
      return read(sql => lookup(sql, node, id));
    },
    put(node, id, revision, value) {
      return protect(() => store.transaction(true, sql => put(sql, node, id, revision, value)));
    },
    list(node) {
      return read(sql => {
        ensure(origin(node), 'INVALID_INPUT');
        const rows = sql('SELECT * FROM operations WHERE node=? ORDER BY id LIMIT ?').iterate(node, maxRows + 1);
        const result = [];
        for (const row of rows) {
          ensure(result.length < maxRows);
          result.push({ id: row.id, ...decode(row) });
        }
        return result;
      });
    },
    close() {
      protect(store.close);
    },
  });
}

export function openHost(options) {
  return protect(() => {
    ensure(options && typeof options === 'object' && !types.isProxy(options), 'INVALID_INPUT');
    const path = Object.getOwnPropertyDescriptor(options, 'path')?.value;
    const flag = Object.getOwnPropertyDescriptor(options, 'create');
    const create = flag ? flag.value : false;
    ensure(typeof create === 'boolean', 'INVALID_INPUT');
    const store = openStore(path, create);
    try {
      return attach(store);
    } catch (error) {
      store.close();
      throw error;
    }
  });
}
