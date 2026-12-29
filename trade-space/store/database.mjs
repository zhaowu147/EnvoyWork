// One private database, one exclusive SQLite owner. No PID files to outlive a crash.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, opendirSync, realpathSync, statfsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const application = 0x54533331;
const fileLimit = 8 * 1024 ** 3;
const reserve = 128 * 1024 ** 2;

// One maximum revision plus room for the event, indexes and SQLite overflow pages.
const perReservation = 1024 ** 2 + 64 * 1024;
export function reservedCount(sql) {
  return sql('SELECT count(*) AS n FROM reservations').get().n;
}

function freeSpace(path, protectedBytes = 0) {
  const { bavail, bsize } = statfsSync(path, { bigint: true });
  // Leave room for one maximum upload and its journal beyond the recovery reserve.
  check(bavail * bsize >= BigInt(reserve + 4 * 1024 ** 2 + protectedBytes), 'LIMIT');
}

export const id = () => randomBytes(16).toString('hex');
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export class Failure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function check(condition, code = 'UNAVAILABLE') {
  if (!condition) throw new Failure(code);
}

export function revision(sql, space, file, version) {
  const row = sql(`SELECT r.content,r.seq,e.data FROM revisions r JOIN events e
    ON e.space=r.space AND e.seq=r.seq WHERE r.space=? AND r.file=? AND r.version=? AND e.op='put'`)
    .get(space, file, version);
  check(row, 'NOT_FOUND');
  const meta = JSON.parse(row.data);
  check(meta.file === file && meta.version === version && meta.size === row.content.length
    && sha256(row.content) === meta.digest);
  return { meta, bytes: row.content, seq: row.seq };
}

function schema(version) {
  // A settled event has a ledger reference but no caller-signed request ID.
  const required = version === 1 ? 'NOT NULL' : '';
  return `
  PRAGMA application_id = ${application};
  PRAGMA user_version = ${version};
  CREATE TABLE provider (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    id TEXT NOT NULL, reviewer TEXT NOT NULL, rules TEXT NOT NULL,
    spaces INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE spaces (
    space TEXT PRIMARY KEY, title TEXT NOT NULL, creator TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('buyer','seller')),
    state TEXT NOT NULL CHECK(state IN ('waiting','open','closed')),
    peer TEXT, expires INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX created ON spaces(creator,space);
  CREATE INDEX joined ON spaces(peer,space);
  CREATE INDEX admitted ON spaces(space) WHERE peer IS NOT NULL;
  CREATE TABLE events (
    space TEXT NOT NULL REFERENCES spaces(space), seq INTEGER NOT NULL,
    at INTEGER NOT NULL, actor TEXT NOT NULL, principal TEXT NOT NULL,
    op TEXT NOT NULL, data TEXT NOT NULL,
    rid TEXT ${required}, fingerprint TEXT ${required}, result TEXT ${required},
    PRIMARY KEY(space,seq), UNIQUE(actor,rid)
  ) STRICT, WITHOUT ROWID;
  CREATE UNIQUE INDEX applicants ON events(space,actor) WHERE op='request';
  CREATE TABLE grants (
    space TEXT NOT NULL REFERENCES spaces(space), principal TEXT NOT NULL,
    agent TEXT NOT NULL, until INTEGER NOT NULL,
    PRIMARY KEY(space,principal,agent)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE revisions (
    space TEXT NOT NULL, file TEXT NOT NULL, version INTEGER NOT NULL,
    seq INTEGER NOT NULL, content BLOB NOT NULL CHECK(length(content) BETWEEN 1 AND 1048576),
    FOREIGN KEY(space,seq) REFERENCES events(space,seq),
    UNIQUE(space,file,version)
  ) STRICT;
  CREATE TABLE reviews (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL,
    space TEXT NOT NULL REFERENCES spaces(space), op TEXT NOT NULL,
    file TEXT, version INTEGER, position TEXT
  ) STRICT;
  CREATE INDEX inspected ON reviews(space,seq);
`;
}

const settlementSchema = `
  CREATE TABLE binding (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), ledger TEXT NOT NULL
  ) STRICT;
  CREATE TABLE deals (
    space TEXT PRIMARY KEY REFERENCES spaces(space), snapshot TEXT NOT NULL,
    reference TEXT UNIQUE, instruction TEXT,
    CHECK ((reference IS NULL) = (instruction IS NULL))
  ) STRICT;
  CREATE INDEX controls ON events(space,actor,op,seq);
`;

const disputeSchema = `
  CREATE TABLE authority (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), arbitrator TEXT NOT NULL
  ) STRICT;
  CREATE TABLE referrals (
    space TEXT PRIMARY KEY REFERENCES deals(space)
  ) STRICT, WITHOUT ROWID;
`;

// Resolve aliases before either service can create a file in the other's directory.
export function separate(dir, escrowDir, mode) {
  function canonical(path) {
    check(typeof path === 'string' && path.length && !path.includes('\0'), 'INVALID');
    const absolute = resolve(path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) return join(realpathSync(dirname(absolute)), basename(absolute));
    check(stat.isDirectory() && stat.uid === process.geteuid() && (stat.mode & 0o7777) === 0o700);
    if (mode === 'create') {
      const directory = opendirSync(absolute);
      try { check(!directory.readSync(), 'CONFLICT'); } finally { directory.closeSync(); }
    }
    return realpathSync(absolute);
  }
  try {
    const trade = canonical(dir);
    const ledger = canonical(escrowDir);
    check(trade !== ledger && !trade.startsWith(ledger + '/') && !ledger.startsWith(trade + '/'), 'INVALID');
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure('UNAVAILABLE');
  }
}

function privatePath(dir, create) {
  check(typeof dir === 'string' && dir.length && !dir.includes('\0'), 'INVALID');
  dir = dir.replace(/\/+$/, '');
  check(dir, 'INVALID');
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const uid = process.geteuid();
  function directory() {
    const stat = lstatSync(dir);
    check(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700);
    return stat;
  }
  const parent = directory();
  const path = join(realpathSync(dir), 'trade.sqlite');
  function inspect(suffix = '') {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (stat) check(stat.isFile() && stat.nlink === 1 && stat.uid === uid
      && (stat.mode & 0o7777) === 0o600 && stat.size <= fileLimit);
    return stat;
  }
  check(!inspect('-shm') && !inspect('-wal'));
  if (create) {
    check(!inspect() && !inspect('-journal'), 'CONFLICT');
    freeSpace(dir);
    closeSync(openSync(path, 'wx', 0o600));
  } else {
    check(inspect()?.size > 0);
    inspect('-journal');
  }
  const original = inspect();
  function current() {
    const folder = directory();
    check(folder.dev === parent.dev && folder.ino === parent.ino);
    const file = inspect();
    check(file && file.dev === original.dev && file.ino === original.ino);
  }
  return { path, current };
}

// Execute only fixed SQL text supplied by the store, with values bound separately.
export function connect(dir, reviewer, mode, simulation, arbitrator, single) {
  check(mode === 'create' || mode === 'existing', 'INVALID');
  const version = single ? 5 : arbitrator ? 3 : simulation ? 2 : 1;
  const rules = 'trade-3.' + version;
  let db;
  try {
    const { path, current } = privatePath(dir, mode === 'create');
    db = new DatabaseSync(pathToFileURL(path).href + '?mode=rw', { timeout: 100 });
    const statements = new Map();
    function sql(text) {
      if (!statements.has(text)) statements.set(text, db.prepare(text));
      return statements.get(text);
    }
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    if (mode === 'create') {
      db.exec(schema(version));
      if (simulation) db.exec(settlementSchema);
      if (arbitrator) {
        db.exec(disputeSchema);
        sql('INSERT INTO authority VALUES(1,?)').run(arbitrator);
      }
      if (single) db.exec(`CREATE TABLE reservations (
        space TEXT PRIMARY KEY REFERENCES deals(space)
      ) STRICT, WITHOUT ROWID`);
      sql('INSERT INTO provider(singleton,id,reviewer,rules) VALUES(1,?,?,?)').run(id(), reviewer, rules);
    }
    check(sql('PRAGMA application_id').get().application_id === application);
    check(sql('PRAGMA user_version').get().user_version === version);
    check(sql('PRAGMA journal_mode').get().journal_mode === 'delete');
    const row = sql('SELECT id,reviewer,rules FROM provider WHERE singleton=1').get();
    check(row?.rules === rules && /^[0-9a-f]{32}$/.test(row.id));
    check(row.reviewer === reviewer, 'DENIED');
    if (arbitrator) check(sql('SELECT arbitrator FROM authority WHERE singleton=1').get()?.arbitrator === arbitrator, 'DENIED');
    check(sql('PRAGMA quick_check(1)').get().quick_check === 'ok');
    const size = sql('PRAGMA page_size').get().page_size;
    if (single) check(reservedCount(sql) * 1024 ** 2 + sql('SELECT bytes FROM provider').get().bytes <= 4 * 1024 ** 3);
    db.exec(`PRAGMA max_page_count=${fileLimit / size}`);
    db.exec('COMMIT');
    current();

    function usedBytes() {
      return (sql('PRAGMA page_count').get().page_count - sql('PRAGMA freelist_count').get().freelist_count) * size;
    }
    function intakeRoom(extra = 0) {
      const protectedBytes = single ? (reservedCount(sql) + extra) * perReservation : 0;
      freeSpace(path, protectedBytes);
      check(usedBytes() + protectedBytes <= fileLimit - reserve, 'LIMIT');
    }
    function canReserve() {
      try {
        intakeRoom(1);
        return true;
      } catch {
        return false;
      }
    }
    function transaction(action) {
      try {
        current();
        db.exec('BEGIN');
        const changes = () => sql('SELECT total_changes() AS n').get().n;
        const before = single && changes();
        let intake = false;
        const value = action(() => {
          freeSpace(path);
          intake = true;
        });
        if (intake) {
          if (single) intakeRoom();
          else check(usedBytes() <= fileLimit - reserve, 'LIMIT');
        } else if (single && changes() !== before) {
          // Recovery and inspection may spend the soft margin, never another order's file.
          check(usedBytes() + reservedCount(sql) * perReservation <= fileLimit, 'LIMIT');
        }
        current();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { throw new Failure('UNAVAILABLE'); }
        if (error instanceof Failure) throw error;
        throw new Failure(error.errcode === 13 ? 'LIMIT' : 'UNAVAILABLE');
      }
    }
    return { provider: row.id, rules, arbitrator, single, sql, canReserve, transaction, close: () => db.close() };
  } catch (error) {
    try { db?.close(); } catch {}
    if (error instanceof Failure) throw error;
    throw new Failure('UNAVAILABLE');
  }
}
