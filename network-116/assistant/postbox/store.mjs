// Reuse the host adapter's private file checks, JSON budget and transactions.
// The postbox has a separate format, lifetime and keys. No service opens it.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { createOwner, isOwner } from '../../core/index.mjs';
import { createEncryptionKey } from '../../core/mail.mjs';
import { encode, ensure, openPrivate, protect } from '../host/store.mjs';

const maxRows = 128;
const maxBytes = 1024 * 1024;
const maxJobs = 4096;
export const retention = 30 * 86_400_000;
const schema = [
  `CREATE TABLE cleanup (
    node TEXT NOT NULL, key TEXT NOT NULL, mid TEXT NOT NULL, digest TEXT NOT NULL,
    at INTEGER NOT NULL CHECK(at>0), discard INTEGER NOT NULL CHECK(discard IN (0,1)),
    attempt INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(node,key,mid,digest)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    owner TEXT NOT NULL, box TEXT NOT NULL, x TEXT NOT NULL,
    signer BLOB NOT NULL CHECK(length(signer)=48),
    opener BLOB NOT NULL CHECK(length(opener)=48)
  ) STRICT`,
  `CREATE TABLE leases (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB))<=65536),
    digest BLOB NOT NULL CHECK(length(digest)=32)
  ) STRICT`,
  `CREATE TABLE records (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 2 AND ${maxBytes}),
    digest BLOB NOT NULL CHECK(length(digest)=32)
  ) STRICT, WITHOUT ROWID`,
];

function checksum(id, revision, payload) {
  return createHash('sha256').update(JSON.stringify([id, revision])).update(payload).digest();
}

function readValue(row) {
  const { id, revision, payload } = row;
  ensure(checksum(id, revision, payload).equals(row.digest));
  const value = JSON.parse(payload);
  ensure(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}

function validId(id) {
  ensure(typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id), 'INVALID_INPUT');
}

function lookup(sql, id) {
  validId(id);
  const row = sql('SELECT * FROM records WHERE id=?').get(id);
  return row && { revision: row.revision, value: readValue(row) };
}

function save(sql, id, revision, value) {
  ensure(Number.isSafeInteger(revision) && revision >= 0, 'INVALID_INPUT');
  const old = lookup(sql, id);
  ensure((old?.revision ?? 0) === revision, 'CONFLICT');
  ensure(revision < Number.MAX_SAFE_INTEGER, 'CAPACITY');
  if (!old) ensure(sql('SELECT count(*) AS n FROM records').get().n < maxRows, 'CAPACITY');
  const payload = encode(value, maxBytes);
  const next = revision + 1;
  sql(`INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    revision=excluded.revision, payload=excluded.payload, digest=excluded.digest`)
    .run(id, next, payload, checksum(id, next, payload));
  return { revision: next, value: JSON.parse(payload) };
}

function writeLeases(sql, value) {
  const payload = encode(value, 65536);
  sql('INSERT OR REPLACE INTO leases VALUES(1,?,?)').run(payload, checksum('leases', 1, payload));
}

function leases(sql) {
  const row = sql('SELECT * FROM leases WHERE singleton=1').get();
  return readValue({ ...row, id: 'leases', revision: 1 });
}

function initialize(sql, host) {
  const owner = host.ensureOwner();
  ensure(isOwner(owner));
  const signing = createOwner();
  const opening = createEncryptionKey();
  const format = { type: 'pkcs8', format: 'der' };
  const signer = signing.privateKey.export(format);
  const opener = opening.privateKey.export(format);
  try {
    sql('INSERT INTO identity VALUES(1,?,?,?,?,?)').run(owner, signing.owner, opening.x, signer, opener);
    writeLeases(sql, { grants: [], route: null });
  } finally {
    signer.fill(0);
    opener.fill(0);
  }
}

function restore(key, kind, x) {
  const privateKey = createPrivateKey({ key, type: 'pkcs8', format: 'der' });
  ensure(privateKey.asymmetricKeyType === kind);
  ensure(createPublicKey(privateKey).export({ format: 'jwk' }).x === x);
  return privateKey;
}

function load(sql, host) {
  const row = sql('SELECT * FROM identity WHERE singleton=1').get();
  ensure(row);
  try {
    const { owner, box, x } = row;
    ensure(isOwner(owner) && isOwner(box) && box !== owner && host.identity().owner === owner);
    const signer = restore(row.signer, 'ed25519', box.slice(4));
    const opener = restore(row.opener, 'x25519', x);
    ensure(sql('SELECT count(*) AS n FROM cleanup').get().n <= maxJobs);
    let rows = 0;
    for (const record of sql('SELECT * FROM records').iterate()) {
      ensure(++rows <= maxRows);
      validId(record.id);
      readValue(record);
    }
    return { owner, box, x, signer, opener };
  } finally {
    row.signer.fill(0);
    row.opener.fill(0);
  }
}

function prune(sql) {
  sql('DELETE FROM cleanup WHERE at<=?').run(Date.now() - retention);
}

export function openLocal(path, create, host) {
  const database = openPrivate(path, create, {
    applicationId: 0x45575035, maxPages: 40_960, schema,
    initialize: sql => initialize(sql, host),
  });
  function read(fn) {
    return protect(() => database.transaction(false, fn));
  }
  function write(fn) {
    return protect(() => database.transaction(true, fn));
  }
  let keys;
  try {
    keys = read(sql => load(sql, host));
  } catch (error) {
    database.close();
    throw error;
  }
  return {
    keys,
    close: database.close,
    get: id => read(sql => lookup(sql, id) ?? null),
    put: (id, revision, value) => write(sql => save(sql, id, revision, value)),
    list: () => read(sql => {
      const rows = [];
      for (const row of sql('SELECT * FROM records ORDER BY id LIMIT ?').iterate(maxRows + 1)) {
        ensure(rows.length < maxRows);
        validId(row.id);
        rows.push({ id: row.id, revision: row.revision, value: readValue(row) });
      }
      return rows;
    }),
    leases: () => read(leases),
    update: change => write(sql => writeLeases(sql, change(leases(sql)))),
    queue(sites, item, discard) {
      return write(sql => {
        prune(sql);
        for (const { node, key } of sites) {
          sql(`INSERT INTO cleanup(node,key,mid,digest,at,discard) VALUES(?,?,?,?,?,?)
            ON CONFLICT(node,key,mid,digest) DO NOTHING`)
            .run(node, key, item.mid, item.digest, item.at, Number(discard));
        }
        ensure(sql('SELECT count(*) AS n FROM cleanup').get().n <= maxJobs, 'CAPACITY');
      });
    },
    pending({ node, key }, item) {
      return write(sql => {
        prune(sql);
        const where = item ? ' AND mid=? AND digest=?' : '';
        const args = item ? [item.mid, item.digest] : [];
        const jobs = sql(`SELECT mid,digest,at,discard FROM cleanup WHERE node=? AND key=?${where}
          ORDER BY attempt, at, mid LIMIT 8`).all(node, key, ...args);
        for (const { mid, digest } of jobs) {
          sql('UPDATE cleanup SET attempt=attempt+1 WHERE node=? AND key=? AND mid=? AND digest=?')
            .run(node, key, mid, digest);
        }
        return jobs;
      });
    },
    finish({ node, key }, { mid, digest }) {
      return write(sql => {
        sql('DELETE FROM cleanup WHERE node=? AND key=? AND mid=? AND digest=?')
          .run(node, key, mid, digest);
      });
    },
  };
}
