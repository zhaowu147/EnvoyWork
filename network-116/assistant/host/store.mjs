// Adapt the pre-open marker and transaction checks from directory/storage.mjs.
// This is a different format and never imports or opens a directory service.
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { types } from 'node:util';
import { pathToFileURL } from 'node:url';

const applicationId = 0x45574832; // EWH2
const format = 1;
const pageSize = 4096;
const maxPages = 8192;
export const maxRows = 128;
export const maxBytes = 128 * 1024;

const schema = [
  `CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    state TEXT NOT NULL CHECK(state IN ('new','ready')),
    owner TEXT,
    total INTEGER NOT NULL CHECK(total BETWEEN 0 AND ${maxRows}),
    CHECK((state='new')=(owner IS NULL))
  ) STRICT`,
  `CREATE TABLE operations (
    node TEXT NOT NULL,
    id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 2 AND ${maxBytes}),
    digest BLOB NOT NULL CHECK(length(digest)=32),
    PRIMARY KEY(node,id)
  ) STRICT, WITHOUT ROWID`,
  // Never rewrite the signing key's page to maintain operation counts.
  `CREATE TABLE signer (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    secret BLOB NOT NULL CHECK(length(secret)=48)
  ) STRICT`,
];

class HostError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function ensure(ok, code = 'UNAVAILABLE') {
  if (!ok) throw new HostError(code);
}

// Never expose filesystem paths, SQL, serialized input or provider diagnostics.
export function protect(action) {
  try {
    return action();
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('UNAVAILABLE');
  }
}

export function origin(node) {
  if (typeof node !== 'string' || node.length > 1024 || !URL.canParse(node)) return false;
  const url = new URL(node);
  if (url.origin !== node || url.port === '0') return false;
  const local = ['localhost', '[::1]'].includes(url.hostname) || /^127(\.\d+){3}$/.test(url.hostname);
  return url.protocol === 'https:' || (url.protocol === 'http:' && local);
}

// Reject accessors, custom serializers and lossy non-JSON values before encoding.
// The preliminary budget also bounds repeated references and deeply nested input.
export function encode(value, limit = maxBytes) {
  let budget = limit;
  function visit(item, depth) {
    const cost = typeof item === 'string' ? item.length + 2 : 1;
    budget -= cost;
    ensure(depth <= 64 && budget >= 0, 'CAPACITY');
    if (item === null || typeof item === 'boolean' || typeof item === 'string'
        || Number.isFinite(item)) return;
    ensure(typeof item === 'object' && !types.isProxy(item), 'INVALID_INPUT');
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    ensure(array ? proto === Array.prototype : proto === Object.prototype || proto === null,
      'INVALID_INPUT');
    if (array) ensure(item.length <= budget, 'CAPACITY');
    const keys = Reflect.ownKeys(item);
    if (array) {
      ensure(keys.length === item.length + 1 && keys.pop() === 'length', 'INVALID_INPUT');
    }
    for (const [index, key] of keys.entries()) {
      ensure(typeof key === 'string' && (!array || key === String(index)), 'INVALID_INPUT');
      const field = Object.getOwnPropertyDescriptor(item, key);
      ensure(field.enumerable && Object.hasOwn(field, 'value'), 'INVALID_INPUT');
      if (!array) budget -= key.length;
      visit(field.value, depth + 1);
    }
  }
  ensure(value && typeof value === 'object' && !types.isProxy(value) && !Array.isArray(value),
    'INVALID_INPUT');
  visit(value, 0);
  const text = JSON.stringify(value);
  ensure(Buffer.byteLength(text) <= limit, 'CAPACITY');
  return text;
}

function privateEntry(info, mode, pages) {
  ensure(info.uid === process.geteuid() && (info.mode & 0o7777) === mode);
  if (mode === 0o700) ensure(info.isDirectory());
  else ensure(info.isFile() && info.nlink === 1 && info.size <= pageSize * pages);
}

function inspect(path, pages) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) privateEntry(info, 0o600, pages);
  return info;
}

function sameFile(left, right) {
  ensure(left && left.dev === right.dev && left.ino === right.ino);
}

function checkSidecars(path, fresh, pages) {
  ensure(!inspect(path + '-wal', pages) && !inspect(path + '-shm', pages));
  const journal = inspect(path + '-journal', pages);
  // An existing valid host may need SQLite's hot journal recovery.
  ensure(!fresh || !journal);
}

function dedicatedFile(input, create, applicationId, pages) {
  ensure(typeof input === 'string' && isAbsolute(input) && input.isWellFormed()
    && !input.includes('\0') && !/(?:-wal|-shm|-journal|\/)$/i.test(input)
    && !['.', '..'].includes(basename(input)), 'INVALID_INPUT');
  privateEntry(lstatSync(dirname(input)), 0o700);
  const parent = realpathSync(dirname(input));
  const directory = lstatSync(parent);
  privateEntry(directory, 0o700);
  const path = join(parent, basename(input));
  const existing = inspect(path, pages);
  if (create) ensure(!existing, 'HOST_EXISTS');
  else ensure(existing, 'HOST_MISSING');
  checkSidecars(path, create, pages);

  const flags = create ? 'wx' : constants.O_RDONLY | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  let file;
  try {
    file = fstatSync(fd);
    privateEntry(file, 0o600, pages);
    if (!create) {
      sameFile(existing, file);
      // Check the private format before SQLite can even replay a journal.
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
    const current = lstatSync(parent);
    privateEntry(current, 0o700);
    sameFile(current, directory);
    sameFile(inspect(path, pages), file);
    checkSidecars(path, false, pages);
  }
  check();
  return { path, check };
}

export function openStore(path, create) {
  return openPrivate(path, create, {
    applicationId, maxPages, schema,
    initialize(sql) {
      sql("INSERT INTO identity VALUES(1,'new',NULL,0)").run();
    },
  });
}

// Both local adapters use the same filesystem protections, but never share
// a database. The application marker and schema are checked before any use.
export function openPrivate(path, create, { applicationId, maxPages, schema, initialize }) {
  // A read-only assistant can import the public entry without loading SQLite.
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  ensure(typeof DatabaseSync === 'function' && typeof process.geteuid === 'function', 'UNSUPPORTED');
  const file = dedicatedFile(path, create, applicationId, maxPages);
  // Even during creation, only open the exact file reserved by 'wx'.
  const db = new DatabaseSync(pathToFileURL(file.path).href + '?mode=rw', { timeout: 500 });
  const statements = new Map();
  function sql(source) {
    if (!statements.has(source)) statements.set(source, db.prepare(source));
    return statements.get(source);
  }

  let schemaVersion;
  function transaction(write, action) {
    ensure(db.isOpen, 'CLOSED');
    file.check();
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      if (schemaVersion !== undefined) {
        ensure(sql('PRAGMA schema_version').get().schema_version === schemaVersion);
      }
      const result = action(sql);
      file.check();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function close() {
    if (db.isOpen) db.close();
    statements.clear();
  }

  try {
    ensure(db.location() === file.path);
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;
      PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON; PRAGMA cache_size=-2048`);
    if (create) db.exec(`PRAGMA page_size=${pageSize}`);
    ensure(sql('PRAGMA journal_mode').get().journal_mode === 'delete');
    ensure(sql(`PRAGMA max_page_count=${maxPages}`).get().max_page_count === maxPages);
    transaction(create, () => {
      if (create) {
        db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${format}`);
        for (const ddl of schema) db.exec(ddl);
        initialize(sql);
      }
      ensure(sql('PRAGMA application_id').get().application_id === applicationId);
      ensure(sql('PRAGMA user_version').get().user_version === format);
      ensure(sql('PRAGMA page_size').get().page_size === pageSize);
      const objects = sql('SELECT sql FROM sqlite_schema ORDER BY name LIMIT ?').all(schema.length + 1);
      ensure(objects.length === schema.length && schema.every((ddl, i) => objects[i].sql === ddl));
      ensure(sql('PRAGMA quick_check(1)').get().quick_check === 'ok');
      schemaVersion = sql('PRAGMA schema_version').get().schema_version;
    });
    return { transaction, close };
  } catch (error) {
    close();
    throw error;
  }
}
