// Adapt the pre-open checks from directory/storage.mjs and the isolated
// signer page from assistant/host/store.mjs. Neither database is compatible.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createOwner } from '../core/index.mjs';

const applicationId = 0x45574d35; // EWM5
const format = 1;
const pageSize = 4096;
const maxPages = 8_388_608;
const reservePages = 32_768;

const schema = [
  `CREATE TABLE signer (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    key TEXT NOT NULL,
    secret BLOB NOT NULL CHECK(length(secret)=48)
  ) STRICT`,
  `CREATE TABLE meter (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    clock INTEGER NOT NULL CHECK(clock>=0),
    boxes INTEGER NOT NULL CHECK(boxes>=0),
    held INTEGER NOT NULL CHECK(held>=0),
    bytes INTEGER NOT NULL CHECK(bytes>=0),
    controls INTEGER NOT NULL CHECK(controls>=0)
  ) STRICT`,
  `CREATE TABLE leases (
    box TEXT PRIMARY KEY,
    x TEXT NOT NULL,
    until INTEGER NOT NULL,
    held INTEGER NOT NULL CHECK(held>=0),
    pending INTEGER NOT NULL CHECK(pending BETWEEN 0 AND held),
    bytes INTEGER NOT NULL CHECK(bytes>=0),
    window INTEGER NOT NULL,
    accepted INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX idle ON leases(until) WHERE held=0",
  `CREATE TABLE letters (
    seq INTEGER PRIMARY KEY,
    box TEXT NOT NULL REFERENCES leases(box),
    mid TEXT NOT NULL,
    digest TEXT NOT NULL,
    until INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('stored','taken','discarded')),
    size INTEGER NOT NULL CHECK(size>=0),
    payload TEXT,
    UNIQUE(box,mid),
    CHECK((state='stored')=(size>0)),
    CHECK((state='discarded')=(payload IS NULL))
  ) STRICT`,
  'CREATE INDEX deadline ON letters(until,size)',
  "CREATE INDEX queue ON letters(box,until,seq) WHERE state='stored'",
  `CREATE TABLE controls (
    box TEXT NOT NULL,
    nonce TEXT NOT NULL,
    request TEXT NOT NULL,
    until INTEGER NOT NULL,
    PRIMARY KEY(box,nonce)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX replay ON controls(until)',
];

class MailboxError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function ensure(condition, code = 'UNAVAILABLE') {
  if (!condition) throw new MailboxError(code);
}

export function protect(action) {
  try {
    return action();
  } catch (error) {
    if (error instanceof MailboxError) throw error;
    throw new MailboxError('UNAVAILABLE');
  }
}

function inspect(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file) {
    ensure(file.isFile() && file.nlink === 1 && file.size <= maxPages * pageSize);
    ensure(file.uid === process.geteuid() && (file.mode & 0o7777) === 0o600);
  }
  return file;
}

function sidecars(path, fresh) {
  ensure(!inspect(path + '-wal') && !inspect(path + '-shm'));
  const journal = inspect(path + '-journal');
  ensure(!fresh || !journal);
}

function prepareFile(input, existingOnly) {
  ensure(typeof input === 'string' && input.trim() && input.isWellFormed()
    && !input.includes('\0') && !/^(?:file:|:memory:)/i.test(input)
    && !/(?:-journal|-wal|-shm|\/)$/i.test(input), 'INVALID_INPUT');
  ensure(typeof process.geteuid === 'function', 'UNSUPPORTED');
  const path = resolve(input);
  const existing = inspect(path);
  ensure(!existingOnly || existing);
  sidecars(path, !existing);
  const fd = openSync(path, existing ? constants.O_RDONLY | constants.O_NOFOLLOW : 'wx', 0o600);
  let file;
  try {
    file = fstatSync(fd);
    if (existing) {
      ensure(file.dev === existing.dev && file.ino === existing.ino);
      const header = Buffer.alloc(100);
      ensure(readSync(fd, header, 0, header.length, 0) === header.length);
      ensure(header.toString('latin1', 0, 16) === 'SQLite format 3\0'
        && header.readUInt16BE(16) === pageSize && header[18] === 1 && header[19] === 1
        && header.readUInt32BE(68) === applicationId && header.readUInt32BE(60) === format);
    }
  } finally {
    closeSync(fd);
  }
  function check() {
    const current = inspect(path);
    ensure(current && current.dev === file.dev && current.ino === file.ino);
    sidecars(path, false);
  }
  check();
  // Never allow SQLite to recreate a file lost between inspection and open.
  return { path: pathToFileURL(path).href + '?mode=rw', fresh: !existing, check };
}

function initialize(db) {
  db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${format}`);
  for (const ddl of schema) db.exec(ddl);
  db.exec('INSERT INTO meter VALUES(1,0,0,0,0,0)');
  const { owner, privateKey } = createOwner();
  const bytes = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    db.prepare('INSERT INTO signer VALUES(1,?,?)').run(owner, bytes);
  } finally {
    bytes.fill(0);
  }
}

function checkFormat(db) {
  const objects = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
  ensure(objects.length === schema.length && schema.every(ddl => objects.some(row => row.sql === ddl)));
  ensure(db.prepare('PRAGMA application_id').get().application_id === applicationId);
  ensure(db.prepare('PRAGMA user_version').get().user_version === format);
  ensure(db.prepare('PRAGMA page_size').get().page_size === pageSize);
  const meter = db.prepare('SELECT * FROM meter WHERE singleton=1').get();
  const leases = db.prepare(`SELECT count(*) AS boxes,coalesce(sum(held),0) AS held,coalesce(sum(pending),0) AS pending,
    coalesce(sum(bytes),0) AS bytes FROM leases`).get();
  const letters = db.prepare(`SELECT count(*) AS held,coalesce(sum(size),0) AS bytes,coalesce(sum(size>0),0) AS pending
    FROM letters INDEXED BY deadline`).get();
  ensure(meter && meter.boxes === leases.boxes && meter.held === leases.held
    && meter.bytes === leases.bytes && meter.held === letters.held && meter.bytes === letters.bytes
    && leases.pending === letters.pending);
  ensure(meter.controls === db.prepare('SELECT count(*) AS n FROM controls').get().n);
  // Keep the disk format unchanged. This connection-local counter shares
  // the delivery transaction and its savepoint, including failed commits.
  db.exec('CREATE TEMP TABLE totals(pending INTEGER NOT NULL) STRICT');
  db.prepare('INSERT INTO temp.totals VALUES(?)').run(leases.pending);
  const { key, secret } = db.prepare('SELECT key,secret FROM signer WHERE singleton=1').get();
  try {
    const privateKey = createPrivateKey({ key: secret, type: 'pkcs8', format: 'der' });
    ensure(privateKey.asymmetricKeyType === 'ed25519'
      && key === 'ew1:' + createPublicKey(privateKey).export({ format: 'jwk' }).x);
    return { key, privateKey };
  } finally {
    secret.fill(0);
  }
}

export function reserveSpace(sql) {
  const used = sql('PRAGMA page_count').get().page_count - sql('PRAGMA freelist_count').get().freelist_count;
  ensure(maxPages - used >= reservePages, 'CAPACITY');
}

export function openStore(path, existingOnly = false) {
  ensure(!existingOnly || path !== ':memory:');
  const file = path === ':memory:' ? { path, fresh: true, check() {} } : prepareFile(path, existingOnly);
  const db = new DatabaseSync(file.path, { timeout: 100 });
  try {
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;
      PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON; PRAGMA cache_size=-16384`);
    if (file.fresh) db.exec(`PRAGMA page_size=${pageSize}`);
    ensure(db.prepare('PRAGMA journal_mode').get().journal_mode === (path === ':memory:' ? 'memory' : 'delete'));
    ensure(db.prepare(`PRAGMA max_page_count=${maxPages}`).get().max_page_count === maxPages);
    db.exec('BEGIN IMMEDIATE');
    if (file.fresh) initialize(db);
    const identity = checkFormat(db);
    const version = db.prepare('PRAGMA schema_version').get().schema_version;
    const dataVersion = db.prepare('PRAGMA data_version').get().data_version;
    file.check();
    db.exec('COMMIT');

    const statements = new Map();
    function sql(source) {
      if (!statements.has(source)) statements.set(source, db.prepare(source));
      return statements.get(source);
    }

    function within(write, operation) {
      ensure(db.isOpen);
      file.check();
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        ensure(sql('PRAGMA schema_version').get().schema_version === version);
        ensure(sql('SELECT 1 FROM signer WHERE key=?').get(identity.key));
        const result = operation();
        file.check();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }

    function transaction(sweep, action) {
      let failure;
      const result = within(true, () => {
        const now = Math.max(Date.now(), sql('SELECT clock FROM meter').get().clock);
        ensure(Number.isSafeInteger(now) && now > 0);
        const pending = sweep(sql, now);
        if (!action) return pending;
        // A refused delivery must not roll back cleanup or spend a nonce.
        db.exec('SAVEPOINT request');
        let response;
        try {
          response = action(sql, now, identity);
        } catch (error) {
          if (!(error instanceof MailboxError) || error.code === 'UNAVAILABLE') throw error;
          db.exec('ROLLBACK TO request');
          failure = error;
        }
        db.exec('RELEASE request');
        return response;
      });
      if (failure) throw failure;
      return result;
    }

    function usage() {
      return within(false, () => {
        // A second writer cannot update this connection's temporary tally.
        ensure(sql('PRAGMA data_version').get().data_version === dataVersion);
        const meter = sql('SELECT held,bytes,boxes,controls FROM meter WHERE singleton=1').get();
        const { pending } = sql('SELECT pending FROM temp.totals').get();
        ensure(meter && pending >= 0 && pending <= meter.held);
        const fileBytes = sql('PRAGMA page_count').get().page_count * pageSize;
        const reusableBytes = sql('PRAGMA freelist_count').get().freelist_count * pageSize;
        return { ...meter, pending, fileBytes, reusableBytes, usedPageBytes: fileBytes - reusableBytes };
      });
    }

    function close() {
      if (db.isOpen) db.close();
      identity.privateKey = null;
    }
    return { key: identity.key, transaction, usage, close };
  } catch (error) {
    db.close();
    throw error;
  }
}
