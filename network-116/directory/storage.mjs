// Adapted from network/src/store-schema.mjs, store.mjs and catalog-capacity.mjs.
// This format shares neither database files nor authorization with that service.
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createOwner } from '../core/index.mjs';

const applicationId = 0x45573116;
const singleFormat = 1;
const pairFormat = 3;
const meshFormat = 6;
const guardedFormat = 7;
const portableFormat = 11;
const hasNodeKey = format => format === meshFormat || format === portableFormat;
const pageSize = 4096;
const maxPages = 2_097_152;
const reservePages = 16_384;
const reservedWithdrawals = 8192;
export const activeLimit = 150_000;
export const retainedLimit = 1_000_000;

// Existing files compare their exact table definitions on open. Only the
// mesh format adds the original pair to the post key.
const catalogSchema = mesh => [
  `CREATE TABLE catalog (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    revision INTEGER NOT NULL CHECK(revision>=0),
    floor INTEGER NOT NULL CHECK(floor>=0),
    active INTEGER NOT NULL CHECK(active BETWEEN 0 AND retained),
    retained INTEGER NOT NULL CHECK(retained>=0)
  ) STRICT`,
  `CREATE TABLE entries (
    slot INTEGER PRIMARY KEY CHECK(slot>0),
    owner TEXT NOT NULL,
    id TEXT NOT NULL,${mesh ? '\n    pair TEXT NOT NULL CHECK(length(pair)=43),' : ''}
    version INTEGER NOT NULL CHECK(version>0),
    revision INTEGER NOT NULL CHECK(revision>0),
    state TEXT NOT NULL CHECK(state IN ('active','expired','withdrawn','conflict')),
    deadline INTEGER,
    digest BLOB NOT NULL CHECK(length(digest)=32),
    payload TEXT,
    CHECK((state IN ('active','withdrawn')) = (payload IS NOT NULL)),
    CHECK(state='active' OR deadline IS NULL),
    UNIQUE(owner,id${mesh ? ',pair' : ''})
  ) STRICT`,
  `CREATE INDEX by_deadline ON entries(deadline) WHERE state='active' AND deadline IS NOT NULL`,
  `CREATE INDEX by_owner ON entries(owner) WHERE state='active'`,
  `CREATE VIRTUAL TABLE hits USING fts5(
    grams, tokenize='trigram case_sensitive 1', detail='none', content='', contentless_delete=1
  )`,
];

const schema = catalogSchema(false);
const feed = [
  `CREATE TABLE lanes (
    lane TEXT PRIMARY KEY CHECK(lane IN ('withdraw','state')),
    issued INTEGER NOT NULL CHECK(issued BETWEEN 0 AND 9007199254740991),
    epoch TEXT,
    after INTEGER NOT NULL CHECK(after BETWEEN 0 AND 9007199254740991),
    CHECK(epoch IS NOT NULL OR after=0)
  ) STRICT`,
  `CREATE TABLE snapshots (
    slot INTEGER PRIMARY KEY REFERENCES entries(slot),
    lane TEXT NOT NULL REFERENCES lanes(lane),
    position INTEGER NOT NULL CHECK(position>0),
    proof TEXT,
    UNIQUE(lane,position)
  ) STRICT`,
];

const pairSchema = [
  ...schema,
  `CREATE TABLE pairing (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    pair TEXT NOT NULL,
    epoch TEXT NOT NULL
  ) STRICT`,
  ...feed,
];

const binding = `CREATE TABLE witness (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    node TEXT NOT NULL,
    stamp TEXT NOT NULL CHECK(length(stamp)=22)
  ) STRICT`;

const nodeSchema = [
  `CREATE TABLE node (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    key TEXT NOT NULL,
    secret BLOB NOT NULL CHECK(length(secret)=48),
    epoch TEXT NOT NULL
  ) STRICT`,
  ...feed,
  `CREATE TABLE sources (
    node TEXT NOT NULL,
    lane TEXT NOT NULL REFERENCES lanes(lane),
    epoch TEXT,
    after INTEGER NOT NULL CHECK(after BETWEEN 0 AND 9007199254740991),
    CHECK(epoch IS NOT NULL OR after=0),
    PRIMARY KEY(node,lane)
  ) STRICT, WITHOUT ROWID`,
];

const meshSchema = [...catalogSchema(true), ...nodeSchema];
const portableSchema = [...schema, ...nodeSchema];

function tables(format) {
  if (format === meshFormat) return meshSchema;
  if (format === portableFormat) return portableSchema;
  if (format === guardedFormat) return [...pairSchema, binding];
  return format === pairFormat ? pairSchema : schema;
}

class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function refuse(code) {
  throw new Refusal(code);
}

export function ensure(condition) {
  if (!condition) refuse('UNAVAILABLE');
}

// Keep paths, query parameters and underlying SQLite errors off the wire.
export function protect(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse('UNAVAILABLE');
  }
}

function inspect(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file) ensure(file.isFile() && file.nlink === 1);
  return file;
}

function checkFiles(path, expected, format) {
  const file = inspect(path);
  ensure(file && file.dev === expected.dev && file.ino === expected.ino);
  ensure(!inspect(path + '-wal') && !inspect(path + '-shm'));
  const journal = inspect(path + '-journal');
  if (hasNodeKey(format)) {
    for (const current of [file, journal]) {
      if (current) ensure(current.uid === process.geteuid() && (current.mode & 0o7777) === 0o600);
    }
  }
}

function prepareFile(path, format, existingOnly) {
  if (hasNodeKey(format) && typeof process.geteuid !== 'function') refuse('UNSUPPORTED');
  const existing = inspect(path);
  if (existing) {
    // Check the format marker before SQLite can recover a journal or create
    // side files. Never initialize an empty, truncated or foreign file.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      ensure(opened.dev === existing.dev && opened.ino === existing.ino);
      if (existingOnly) ensure(opened.size % pageSize === 0 && opened.size <= maxPages * pageSize);
      const header = Buffer.alloc(100);
      ensure(readSync(fd, header, 0, header.length, 0) === header.length);
      ensure(header.toString('latin1', 0, 16) === 'SQLite format 3\0');
      ensure(header.readUInt32BE(68) === applicationId);
      const stored = header.readUInt32BE(60);
      ensure(stored === format || (format === guardedFormat && stored === pairFormat));
      ensure(header[18] === 1 && header[19] === 1);
    } finally {
      closeSync(fd);
    }
    checkFiles(path, existing, format);
    return { file: existing, fresh: false };
  }
  ensure(!existingOnly);
  ensure(!inspect(path + '-journal') && !inspect(path + '-wal') && !inspect(path + '-shm'));
  const fd = openSync(path, 'wx', 0o600);
  try {
    const file = fstatSync(fd);
    checkFiles(path, file, format);
    return { file, fresh: true };
  } finally {
    closeSync(fd);
  }
}

function initialize(db, format, pair) {
  db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${format}`);
  for (const ddl of tables(format)) db.exec(ddl);
  db.exec('INSERT INTO catalog VALUES(1,0,0,0,0)');
  if (format === singleFormat) return;
  const epoch = randomBytes(18).toString('base64url');
  db.exec("INSERT INTO lanes VALUES('withdraw',0,NULL,0),('state',0,NULL,0)");
  if (pair) {
    db.prepare('INSERT INTO pairing VALUES(1,?,?)').run(pair, epoch);
    return;
  }
  // As in mailbox/store.mjs, isolate the private key on a dedicated page.
  const { owner, privateKey } = createOwner();
  const bytes = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    db.prepare('INSERT INTO node VALUES(1,?,?,?)').run(owner, bytes, epoch);
  } finally {
    bytes.fill(0);
  }
}

// An upgrade changes the schema cookie as well as user_version. An already
// open unguarded handle must fail its next transaction, even after a restart
// of the guarded process. Never change the original pairing or lane epochs.
function bindWitness(db, pin) {
  db.exec(binding);
  db.prepare('INSERT INTO witness VALUES(1,?,?)').run(pin.node, pin.stamp);
  db.exec(`PRAGMA user_version=${guardedFormat}`);
}

function checkWitness(sql, pin) {
  ensure(sql('SELECT 1 FROM witness WHERE singleton=1 AND node=? AND stamp=?').get(pin.node, pin.stamp));
}

function loadNode(db) {
  const { key, secret, epoch } = db.prepare('SELECT key,secret,epoch FROM node WHERE singleton=1').get();
  try {
    const privateKey = createPrivateKey({ key: secret, type: 'pkcs8', format: 'der' });
    ensure(privateKey.asymmetricKeyType === 'ed25519'
      && key === 'ew1:' + createPublicKey(privateKey).export({ format: 'jwk' }).x);
    ensure(/^[A-Za-z0-9_-]{24}$/.test(epoch));
    return { key, privateKey, epoch };
  } finally {
    secret.fill(0);
  }
}

function checkFormat(db, format, pair) {
  ensure(db.prepare('PRAGMA application_id').get().application_id === applicationId);
  ensure(db.prepare('PRAGMA user_version').get().user_version === format);
  ensure(db.prepare('PRAGMA page_size').get().page_size === pageSize);
  const objects = db.prepare(`SELECT sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT IN ('hits_data','hits_idx','hits_docsize','hits_config')`).all();
  const expected = tables(format);
  ensure(objects.length === expected.length && expected.every(ddl => objects.some(row => row.sql === ddl)));
  const identity = pair && db.prepare('SELECT pair,epoch FROM pairing WHERE singleton=1').get();
  if (pair) ensure(identity?.pair === pair && /^[A-Za-z0-9_-]{16,128}$/.test(identity.epoch));
  const counts = db.prepare('SELECT * FROM catalog WHERE singleton=1').get();
  ensure(counts && counts.retained === db.prepare('SELECT count(*) AS n FROM entries').get().n);
  ensure(counts.active === db.prepare("SELECT count(*) AS n FROM entries WHERE state='active'").get().n);
  ensure(counts.active === db.prepare('SELECT count(*) AS n FROM hits_docsize').get().n);
  if (format !== singleFormat) {
    ensure(db.prepare('SELECT count(*) AS n FROM lanes').get().n === 2);
    ensure(db.prepare('SELECT count(*) AS n FROM snapshots').get().n === counts.retained);
    ensure(!db.prepare(`SELECT 1 FROM lanes l WHERE issued < (
      SELECT max(position) FROM snapshots WHERE lane=l.lane
    )`).get());
    ensure(!db.prepare('PRAGMA foreign_key_check').get());
  }
  db.exec("INSERT INTO hits(hits) VALUES('integrity-check')");
  return hasNodeKey(format) ? loadNode(db) : identity;
}

export function pageUsage(sql) {
  const pageCount = sql('PRAGMA page_count').get().page_count;
  const freePages = sql('PRAGMA freelist_count').get().freelist_count;
  return { pageSize, pageCount, freePages, usedPages: pageCount - freePages, maxPages };
}

// Compare counts before rounding. A reusable SQLite page is still part of
// the file but the next write can consume it without growing the file.
export function pressure({ active, retained }, usedPages) {
  const reached = percent => active * 100 >= activeLimit * percent
    || retained * 100 >= retainedLimit * percent
    || usedPages * 100 >= maxPages * percent;
  if (reached(85)) return 'paused';
  return reached(70) ? 'warning' : 'ok';
}

export function checkReserve(sql) {
  const { usedPages } = pageUsage(sql);
  if (maxPages - usedPages < reservePages) refuse('CAPACITY');
  return usedPages;
}

// A withdrawal may arrive before the post. Existing IDs never need a new slot.
export function checkNewId(retained, state) {
  const reserve = state === 'withdrawn' ? reservedWithdrawals : 0;
  if (retained >= retainedLimit + reserve) refuse('CAPACITY');
}

export function openStore(input, { pair, index, existing: existingOnly = false, witness }) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') || /^file:/i.test(input)
      || typeof existingOnly !== 'boolean' || (existingOnly && input === ':memory:')
      || (input !== ':memory:' && /^:memory:/i.test(input))
      || /(?:-wal|-shm|-journal|\.116-lock)$/i.test(input)) {
    refuse('INVALID_INPUT');
  }
  const memory = input === ':memory:';
  ensure(index === undefined || (!pair && (index === 'mesh' || index === 'portable')));
  ensure(!witness || pair);
  const format = index === 'portable' ? portableFormat : index === 'mesh' ? meshFormat
    : witness ? guardedFormat : pair ? pairFormat : singleFormat;
  const path = memory ? input : resolve(input);
  const { file, fresh } = memory ? { fresh: true } : prepareFile(path, format, existingOnly);
  // Forbid SQLite itself from creating a replacement if a checked file
  // disappears between the header inspection and sqlite3_open_v2.
  const target = (index || existingOnly || witness) && !memory ? pathToFileURL(path).href + '?mode=rw' : path;
  const db = new DatabaseSync(target, { timeout: 100 });
  try {
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;
      PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON; PRAGMA cache_size=-16384`);
    if (fresh) db.exec(`PRAGMA page_size=${pageSize}`);
    ensure(db.prepare('PRAGMA journal_mode').get().journal_mode === (memory ? 'memory' : 'delete'));
    ensure(db.prepare(`PRAGMA max_page_count=${maxPages}`).get().max_page_count === maxPages);
    if (existingOnly) {
      ensure(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode === 'exclusive');
      db.exec('BEGIN EXCLUSIVE');
      ensure(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
    } else {
      db.exec('BEGIN IMMEDIATE');
    }
    // Validate the complete legacy schema, group and catalogue before the
    // one-way change. A failed open rolls both the pin and the marker back.
    if (fresh) initialize(db, witness ? pairFormat : format, pair);
    const upgrading = witness && db.prepare('PRAGMA user_version').get().user_version === pairFormat;
    const identity = checkFormat(db, upgrading ? pairFormat : format, pair);
    if (upgrading) bindWitness(db, witness);
    if (witness) checkWitness(source => db.prepare(source), witness);
    const epoch = identity?.epoch;
    const schemaVersion = db.prepare('PRAGMA schema_version').get().schema_version;
    if (!memory) checkFiles(path, file, format);
    db.exec(fresh || upgrading ? 'COMMIT' : 'ROLLBACK');

    // All statements are fixed by this module and its caller. User data is
    // bound separately, including the entire FTS expression.
    const statements = new Map();
    function sql(source) {
      if (!statements.has(source)) statements.set(source, db.prepare(source));
      return statements.get(source);
    }

    function transaction(write, run) {
      ensure(db.isOpen);
      if (!memory) checkFiles(path, file, format);
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        ensure(sql('PRAGMA schema_version').get().schema_version === schemaVersion);
        if (pair) ensure(sql('SELECT 1 FROM pairing WHERE pair=? AND epoch=?').get(pair, epoch));
        if (witness) {
          ensure(sql('PRAGMA user_version').get().user_version === guardedFormat);
          checkWitness(sql, witness);
        }
        if (index) ensure(sql('SELECT 1 FROM node WHERE key=? AND epoch=?').get(identity.key, epoch));
        const catalog = sql('SELECT * FROM catalog WHERE singleton=1').get();
        ensure(catalog);
        const result = run(sql, catalog, index ? identity.privateKey : undefined);
        if (!memory) checkFiles(path, file, format);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }

    function close() {
      if (db.isOpen) db.close();
      if (index) identity.privateKey = null;
    }
    return { transaction, close, epoch, index, nodeKey: index ? identity.key : null };
  } catch (error) {
    db.close();
    throw error;
  }
}
