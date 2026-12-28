// One fixed pair per private file. No directory payload, client nonce,
// request history or private signing key belongs in this database.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isId, isOwner, pairId, verifyHead } from '../core/index.mjs';
import { origin } from '../core/wire.mjs';
import { bindFeed, feedSchema } from './feed-store.mjs';

const applicationId = 0x45575737; // EWW7
const pageSize = 4096;
const maxPages = 1_048_576;
const reservePages = 16_384;
const maxKeys = 1_000_000;

// Keep the exact version 1 DDL. Version 2 adds a current sequence and an
// indexed deadline to the original state, without duplicating its proof.
function schemaFor(subscribed) {
  const extra = subscribed ? ' seq INTEGER NOT NULL CHECK(seq>0), due INTEGER,' : '';
  return [
    `CREATE TABLE instance (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    node TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL,
    stamp TEXT NOT NULL, retained INTEGER NOT NULL CHECK(retained>=0)
  ) STRICT`,
    `CREATE TABLE states (
    owner TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
    kind TEXT NOT NULL CHECK(kind IN ('pending','confirmed','expired','conflict','withdrawn')),
    head TEXT NOT NULL, other TEXT,${extra}
    CHECK((kind='conflict')=(other IS NOT NULL)),
    PRIMARY KEY(owner,id)
  ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX unconfirmed ON states(owner,id) WHERE kind='pending'",
    ...(subscribed ? feedSchema : []),
  ];
}

class StoreError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireState(value, code = 'UNAVAILABLE') {
  if (!value) throw new StoreError(code);
}

function protect(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError('UNAVAILABLE');
  }
}

// Follow mailbox/store.mjs: exclusive creation, private regular files,
// a role-specific format check and mode=rw even after inspecting the path.
function inspect(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file) requireState(file.isFile() && file.nlink === 1 && file.uid === process.geteuid()
    && (file.mode & 0o7777) === 0o600 && file.size <= maxPages * pageSize);
  return file;
}

function prepare(path, fresh, version) {
  function sidecars(creating) {
    requireState(!inspect(path + '-wal') && !inspect(path + '-shm'));
    requireState(!inspect(path + '-journal') || !creating);
  }
  const prior = inspect(path);
  requireState(fresh ? !prior : prior && prior.size >= pageSize);
  sidecars(fresh);
  const fd = openSync(path, fresh ? 'wx' : constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
  let file;
  try {
    file = fstatSync(fd);
    if (!fresh) {
      requireState(file.dev === prior.dev && file.ino === prior.ino);
      const header = Buffer.alloc(100);
      requireState(readSync(fd, header, 0, header.length, 0) === header.length
        && header.toString('latin1', 0, 16) === 'SQLite format 3\0'
        && header.readUInt16BE(16) === pageSize && header[18] === 1 && header[19] === 1
        && header.readUInt32BE(68) === applicationId && header.readUInt32BE(60) === version);
    }
  } finally {
    closeSync(fd);
  }
  return function checkFile() {
    const current = inspect(path);
    requireState(current && current.dev === file.dev && current.ino === file.ino);
    sidecars(false);
  };
}

function initialize(db, node, a, b, fresh, version) {
  const schema = schemaFor(version === 2);
  db.exec(`PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=EXTRA;
    PRAGMA secure_delete=ON; PRAGMA cache_size=-8192; PRAGMA locking_mode=EXCLUSIVE`);
  if (fresh) db.exec(`PRAGMA page_size=${pageSize}`);
  requireState(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
  requireState(db.prepare(`PRAGMA max_page_count=${maxPages}`).get().max_page_count === maxPages);
  db.exec('BEGIN EXCLUSIVE');
  if (fresh) {
    db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${version}`);
    for (const statement of schema) db.exec(statement);
    db.prepare('INSERT INTO instance VALUES(1,?,?,?,?,0)').run(node, a, b, randomBytes(16).toString('base64url'));
  }
  requireState(db.prepare('PRAGMA application_id').get().application_id === applicationId
    && db.prepare('PRAGMA user_version').get().user_version === version);
  requireState(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
  const objects = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
  requireState(objects.length === schema.length && schema.every(ddl => objects.some(row => row.sql === ddl)));
  const instance = db.prepare('SELECT * FROM instance WHERE singleton=1').get();
  requireState(instance && instance.node === node && instance.a === a && instance.b === b
    && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(instance.stamp)
    && instance.retained === db.prepare('SELECT count(*) AS n FROM states').get().n
    && instance.retained <= maxKeys);
  return instance.stamp;
}

function same(a, b) {
  // Both heads are already verified against the very same key and pair.
  return a.version === b.version && a.signature === b.signature;
}

function expired(head, now) {
  return head.expiresAt !== null && head.expiresAt <= now;
}

// A lower withdrawal still terminates the key. Equal replays never remove a
// conflict or restore an expired publication, even if the clock moves back.
function observeState(current, head, now) {
  if (current?.kind === 'withdrawn') return current;
  if (head.action === 'withdraw') return { kind: 'withdrawn', head };
  if (!current || head.version > current.head.version) {
    return { kind: expired(head, now) ? 'expired' : 'pending', head };
  }
  if (head.version < current.head.version || current.kind === 'conflict' || same(current.head, head)) {
    return current;
  }
  return { kind: 'conflict', head: current.head, other: head };
}

function bind(db, checkFile, pair, stamp, feed, display) {
  const read = db.prepare('SELECT revision,kind,head,other FROM states WHERE owner=? AND id=?');
  const write = db.prepare(`INSERT INTO states VALUES(?,?,?,?,?,?${feed ? ',?,?' : ''}) ON CONFLICT(owner,id)
    DO UPDATE SET revision=excluded.revision,kind=excluded.kind,head=excluded.head,other=excluded.other
    ${feed ? ',seq=excluded.seq,due=excluded.due' : ''}`);
  const count = db.prepare('UPDATE instance SET retained=retained+1 WHERE singleton=1 AND retained<?');
  const unconfirmed = db.prepare("SELECT owner,id FROM states INDEXED BY unconfirmed WHERE kind='pending' LIMIT ?");

  function validate(head, key) {
    const value = verifyHead(head);
    requireState(value.pair === pair && value.owner === key.owner && value.id === key.id);
    return value;
  }

  function decode(row, key = row) {
    if (!row) return null;
    const head = validate(JSON.parse(row.head), key);
    requireState((row.kind === 'withdrawn') === (head.action === 'withdraw'));
    if (row.kind === 'expired') requireState(head.expiresAt !== null);
    if (row.kind === 'conflict') {
      const other = validate(JSON.parse(row.other), key);
      requireState(other.action === 'publish' && other.version === head.version && !same(head, other));
      return { kind: row.kind, head, other };
    }
    return { kind: row.kind, head };
  }

  // Read, compare and commit synchronously. No network wait can hold a lock
  // or separate the revision check from the decision to enable display.
  function transaction(operation) {
    return protect(() => {
      checkFile();
      db.exec('BEGIN IMMEDIATE');
      // No mutation of the derived tree until the corresponding history is
      // durable. Even a failed expiry sweep must leave the old tree intact.
      const staged = display ? [] : undefined;
      try {
        const now = Date.now();
        requireState(Number.isSafeInteger(now) && now > 0);
        const result = operation(now, staged);
        checkFile();
        db.exec('COMMIT');
        display?.committed(staged);
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  function change(key, operation, now, staged) {
    const row = read.get(key.owner, key.id);
    const original = decode(row, key);
    let current = original;
    if (current && ['pending', 'confirmed'].includes(current.kind) && expired(current.head, now)) {
      current = { kind: 'expired', head: current.head };
    }
    let revision = row?.revision ?? 0;
    const result = operation(current, revision, now);
    if (result.state !== original) {
      if (!original) requireState(count.run(maxKeys).changes === 1, 'CAPACITY');
      const { kind, head, other } = result.state;
      requireState(Number.isSafeInteger(++revision), 'CAPACITY');
      const values = [key.owner, key.id, revision, kind, JSON.stringify(head), other ? JSON.stringify(other) : null];
      if (feed) {
        const due = kind === 'pending' || kind === 'confirmed' ? head.expiresAt : null;
        const item = feed.append(kind, head);
        values.push(item.seq, due);
        staged?.push(item);
      }
      write.run(...values);
      if (!original) {
        const used = db.prepare('PRAGMA page_count').get().page_count
          - db.prepare('PRAGMA freelist_count').get().freelist_count;
        requireState(used <= maxPages - reservePages, 'CAPACITY');
      }
    }
    return { kind: result.state?.kind ?? 'missing', revision, head: result.confirmed ?? null };
  }

  function update(key, operation) {
    return transaction((now, staged) => {
      requireState(key?.pair === pair && isOwner(key.owner) && isId(key.id), 'INVALID_INPUT');
      return change(key, operation, now, staged);
    });
  }

  function observe(input) {
    let head;
    try {
      head = verifyHead(input);
    } catch {
      throw new StoreError('INVALID_RECORD');
    }
    return update(head, (current, revision, now) => ({ state: observeState(current, head, now) }));
  }

  function snapshot(key) {
    const { revision, kind } = update(key, state => ({ state }));
    return { revision, kind };
  }

  function check(key) {
    return update(key, state => ({ state, confirmed: state?.kind === 'confirmed' ? state.head : null })).head;
  }

  function reconcile(key, revision, replies) {
    requireState(Array.isArray(replies) && replies.length === 2, 'INVALID_INPUT');
    return update(key, (state, current, now) => {
      const [left, right] = replies.map(head => head == null ? head : validate(head, key));
      // Even a partial or outdated attempt can carry a signed veto.
      for (const head of [left, right]) if (head) state = observeState(state, head, now);
      if (current !== revision) return { state };
      if (left && right && same(left, right) && same(left, state.head)
          && (state.kind === 'pending' || state.kind === 'confirmed')) {
        if (state.kind === 'pending') state = { kind: 'confirmed', head: left };
        return { state, confirmed: state.head };
      }
      // A live negative answer is different from an offline endpoint.
      if (state?.kind === 'confirmed' && (left === null || right === null)) {
        state = { kind: 'pending', head: state.head };
      }
      return { state };
    }).head;
  }

  function pending(limit) {
    return protect(() => {
      requireState(Number.isInteger(limit) && limit >= 1 && limit <= 1024, 'INVALID_INPUT');
      checkFile();
      return unconfirmed.all(limit).map(({ owner, id }) => ({ pair, owner, id }));
    });
  }

  const store = { stamp, pair, observe, snapshot, check, reconcile, pending };
  if (feed) {
    store.feed = input => transaction((now, staged) => {
      const expire = key => change(key, state => ({ state }), now, staged);
      return feed.page(input, now, expire, decode);
    });
  }
  if (display) {
    // The exclusive connection and synchronous methods leave no other
    // writer between the committed page, its expiry updates and the root.
    store.displayFeed = input => protect(() => {
      display.ready();
      const page = store.feed(input);
      const root = display.at(page.tip);
      const complete = input.mode === 'delta' && !page.reset && !page.more;
      return { page, root: complete ? root : null };
    });
  }
  return store;
}

export function openStore({ path, node, a, b, mode, feedKey, displayRoots = false }) {
  return protect(() => {
    requireState(typeof path === 'string' && path.trim() && path.isWellFormed() && !path.includes('\0')
      && !/^(?:file:|:memory:)/i.test(path) && !/(?:-journal|-wal|-shm|\/)$/i.test(path)
      && (mode === 'create' || mode === 'existing') && [node, a, b].every(origin)
      && new Set([node, a, b]).size === 3, 'INVALID_INPUT');
    requireState(feedKey === undefined || isOwner(feedKey), 'INVALID_INPUT');
    requireState(typeof displayRoots === 'boolean' && (!displayRoots || feedKey !== undefined), 'INVALID_INPUT');
    const version = feedKey === undefined ? 1 : 2;
    const pair = pairId(a, b);
    const fresh = mode === 'create';
    const file = resolve(path);
    const checkFile = prepare(file, fresh, version);
    checkFile();
    const db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw', { timeout: 100 });
    try {
      const stamp = initialize(db, node, a, b, fresh, version);
      const feed = version === 2 ? bindFeed(db, feedKey, fresh, requireState) : null;
      checkFile();
      db.exec('COMMIT');
      const display = displayRoots ? feed.buildDisplay(pair) : null;
      const store = bind(db, checkFile, pair, stamp, feed, display);
      function close() {
        display?.close();
        if (db.isOpen) db.close();
      }
      return Object.freeze({ ...store, node, a, b, close });
    } catch (error) {
      db.close();
      throw error;
    }
  });
}
