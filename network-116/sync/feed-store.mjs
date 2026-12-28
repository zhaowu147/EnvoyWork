// SQLite belongs to one trusted operator, one fixed witness and one pair.
// Use the private-file checks from witness/store.mjs with a separate format.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { digestString } from '../core/wire.mjs';

const applicationId = 0x45575238; // EWR8
const pageSize = 4096;
const maxPages = 262144; // 1 GiB, excluding the rollback journal
const maxTokens = 1_000_000;
const schema = [
  `CREATE TABLE progress (
    id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL,
    after INTEGER NOT NULL CHECK(after>=0), tip INTEGER NOT NULL CHECK(tip>=after),
    issued INTEGER NOT NULL CHECK(issued>=0), clockFloor INTEGER NOT NULL CHECK(clockFloor>=0),
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    phase TEXT NOT NULL CHECK(phase IN ('delta','snapshot','catchup')),
    cycle INTEGER NOT NULL CHECK(cycle>=0),
    base INTEGER NOT NULL CHECK(base BETWEEN 0 AND tip),
    cursor INTEGER NOT NULL CHECK(cursor BETWEEN 0 AND tip),
    known INTEGER NOT NULL CHECK(known BETWEEN 0 AND ${maxTokens}),
    covered INTEGER NOT NULL CHECK(covered BETWEEN 0 AND known),
    CHECK((phase='delta' AND base=0 AND cursor=after AND covered=known)
      OR (phase='snapshot' AND ((base=0 AND cursor=0) OR (base>after AND cursor>0 AND cursor<base)))
      OR (phase='catchup' AND base>after AND cursor>=base))
  ) STRICT`,
  `CREATE TABLE evidence (
    slot INTEGER NOT NULL CHECK(slot IN (0,1)),
    token TEXT NOT NULL CHECK(length(token)=43),
    seq INTEGER NOT NULL CHECK(seq>0),
    kind TEXT NOT NULL CHECK(kind IN ('pending','confirmed','expired','conflict','withdrawn')),
    fingerprint TEXT, expiresAt INTEGER CHECK(expiresAt>0),
    cycle INTEGER NOT NULL CHECK(cycle>=0),
    PRIMARY KEY(slot,token), UNIQUE(slot,seq),
    CHECK((kind='confirmed' AND fingerprint IS NOT NULL AND length(fingerprint)=43)
      OR (kind<>'confirmed' AND fingerprint IS NULL AND expiresAt IS NULL))
  ) STRICT, WITHOUT ROWID`,
];

// A display database uses the original tables plus one root for progress.tip.
// Keep a conflicting signed root sticky even across a crash or an empty poll.
// No signature or lease is restored from this table.
const displaySchema = [...schema, `CREATE TABLE display (
  id INTEGER PRIMARY KEY CHECK(id=1),
  root TEXT CHECK(root IS NULL OR length(root)=43),
  disputed INTEGER NOT NULL CHECK(disputed IN (0,1))
) STRICT`];

class ReplicaError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function check(value, code = 'UNAVAILABLE') {
  if (!value) throw new ReplicaError(code);
}

function inspect(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) check(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid()
    && (stat.mode & 0o7777) === 0o600 && stat.size <= maxPages * pageSize);
  return stat;
}

function prepare(file, fresh, version) {
  function surroundings(creating) {
    const dir = lstatSync(dirname(file));
    check(dir.isDirectory() && dir.uid === process.geteuid() && !(dir.mode & 0o022));
    check(!inspect(file + '-wal') && !inspect(file + '-shm'));
    check(!inspect(file + '-journal') || !creating);
  }
  surroundings(fresh);
  const prior = inspect(file);
  check(fresh ? !prior : prior && prior.size >= pageSize);
  const fd = openSync(file, fresh ? 'wx' : constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
  let opened;
  try {
    opened = fstatSync(fd);
    if (!fresh) {
      check(opened.dev === prior.dev && opened.ino === prior.ino);
      const header = Buffer.alloc(100);
      check(readSync(fd, header, 0, header.length, 0) === header.length
        && header.toString('latin1', 0, 16) === 'SQLite format 3\0'
        && header.readUInt16BE(16) === pageSize && header[18] === 1 && header[19] === 1
        && header.readUInt32BE(68) === applicationId && header.readUInt32BE(60) === version);
    }
  } finally {
    closeSync(fd);
  }
  return () => {
    surroundings(false);
    const current = inspect(file);
    check(current && current.dev === opened.dev && current.ino === opened.ino);
  };
}

function initialize(db, binding, fresh, version) {
  const tables = version === 2 ? displaySchema : schema;
  db.exec(`PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA;
    PRAGMA cache_size=-8192; PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY`);
  if (fresh) db.exec(`PRAGMA page_size=${pageSize}`);
  check(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
  check(db.prepare(`PRAGMA max_page_count=${maxPages}`).get().max_page_count === maxPages);
  db.exec('BEGIN EXCLUSIVE');
  if (fresh) {
    db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${version}`);
    for (const ddl of tables) db.exec(ddl);
    db.prepare("INSERT INTO progress VALUES(1,?,0,0,0,0,0,'delta',0,0,0,0,0)").run(binding);
    if (version === 2) db.exec('INSERT INTO display VALUES(1,NULL,0)');
  }
  check(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
  const objects = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
  check(objects.length === tables.length && tables.every(sql => objects.some(row => row.sql === sql)));
  const p = db.prepare('SELECT * FROM progress WHERE id=1').get();
  check(p && p.binding === binding);
  if (version === 2) {
    const view = db.prepare('SELECT root,disputed FROM display WHERE id=1').get();
    check(view && (digestString(view.root) || (view.root === null && !view.disputed)));
    Object.assign(p, view);
  }
  // Check the two counters only on open. Each page updates them by point reads.
  const active = db.prepare('SELECT count(*) AS n, max(seq) AS last FROM evidence WHERE slot=?').get(p.active);
  const extra = db.prepare(`SELECT count(*) AS n FROM evidence s WHERE s.slot=?
    AND NOT EXISTS (SELECT 1 FROM evidence a WHERE a.slot=? AND a.token=s.token)`).get(1 - p.active, p.active);
  check(active.n + extra.n === p.known && (active.last ?? 0) === p.after);
  const current = db.prepare('SELECT count(*) AS n, max(seq) AS last FROM evidence WHERE slot=? AND cycle=?')
    .get(p.phase === 'delta' ? p.active : 1 - p.active, p.cycle);
  check(current.n === p.covered && (current.last ?? 0) <= p.cursor);
  return p;
}

function same(a, b) {
  return a.seq === b.seq && a.kind === b.kind && a.fingerprint === b.fingerprint && a.expiresAt === b.expiresAt;
}

function bind(db, checkFile, progress) {
  const read = db.prepare('SELECT token,seq,kind,fingerprint,expiresAt,cycle FROM evidence WHERE slot=? AND token=?');
  const put = db.prepare(`INSERT INTO evidence VALUES(?,?,?,?,?,?,?) ON CONFLICT(slot,token)
    DO UPDATE SET seq=excluded.seq,kind=excluded.kind,fingerprint=excluded.fingerprint,
      expiresAt=excluded.expiresAt,cycle=excluded.cycle`);
  const update = db.prepare(`UPDATE progress SET after=?,tip=?,issued=?,clockFloor=?,active=?,phase=?,
    cycle=?,base=?,cursor=?,known=?,covered=? WHERE id=1`);
  const updateRoot = Object.hasOwn(progress, 'root')
    ? db.prepare('UPDATE display SET root=?,disputed=? WHERE id=1') : null;

  function commit(p, work) {
    checkFile();
    db.exec('BEGIN IMMEDIATE');
    try {
      work?.();
      update.run(p.after, p.tip, p.issued, p.clockFloor, p.active, p.phase,
        p.cycle, p.base, p.cursor, p.known, p.covered);
      if (updateRoot && (p.root !== progress.root || p.disputed !== progress.disputed)) {
        updateRoot.run(p.root, p.disputed);
      }
      checkFile();
      db.exec('COMMIT');
      progress = p;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function remember(tip, root = null) {
    // A later merge error must never make the old end look complete again.
    check(tip >= progress.tip, 'CONFLICT');
    if (tip > progress.tip) {
      commit(updateRoot ? { ...progress, tip, root, disputed: 0 } : { ...progress, tip });
    } else if (updateRoot && root !== null && root !== progress.root && !progress.disputed) {
      commit(progress.root === null ? { ...progress, root } : { ...progress, disputed: 1 });
    }
    check(!progress.disputed, 'CONFLICT');
  }

  function applyItem(p, item) {
    const live = read.get(p.active, item.token);
    const staging = p.phase !== 'delta';
    const target = staging ? 1 - p.active : p.active;
    const previous = staging ? read.get(target, item.token) : live;
    const seen = previous?.cycle === p.cycle;
    // A fresh snapshot may repeat a known point, but never rewrite it or
    // insert a different event into the part already applied continuously.
    if (item.seq <= p.after) check(live && same(live, item), 'CONFLICT');
    if (p.phase === 'snapshot') check(!seen, 'CONFLICT');
    for (const prior of [live, previous]) {
      if (!prior) continue;
      check(same(prior, item) || (prior.kind !== 'withdrawn' && item.seq > prior.seq), 'CONFLICT');
    }
    if (!live && !previous) check(++p.known <= maxTokens, 'CAPACITY');
    if (!seen) p.covered++;
    put.run(target, item.token, item.seq, item.kind, item.fingerprint, item.expiresAt, p.cycle);
  }

  function apply(page, verifyTime) {
    const p = { ...progress };
    commit(p, () => {
      check(page.at >= p.issued && page.tip === p.tip, 'CONFLICT');
      if (page.reset) {
        check(Number.isSafeInteger(++p.cycle), 'CAPACITY');
        Object.assign(p, { phase: 'snapshot', base: 0, cursor: 0, covered: 0 });
      } else {
        for (const item of page.items) applyItem(p, item);
        p.cursor = page.next;
        if (p.phase === 'snapshot') {
          p.base = page.base;
          if (!page.more) p.phase = 'catchup';
        } else if (p.phase === 'delta') {
          p.after = page.next;
        } else if (!page.more) {
          // No scan or table copy at cutover. Even vetoes seen in interrupted
          // generations must be covered by this snapshot or its later delta.
          check(p.known === p.covered, 'CONFLICT');
          Object.assign(p, { active: 1 - p.active, phase: 'delta', after: page.next, base: 0 });
        }
      }
      p.issued = page.at;
      p.clockFloor = verifyTime();
    });
  }

  function lookup(token) {
    const row = read.get(progress.active, token);
    if (!row || row.kind !== 'confirmed') return null;
    check(digestString(row.fingerprint));
    const { seq, kind, fingerprint, expiresAt } = row;
    return { seq, token, kind, fingerprint, expiresAt };
  }

  // On restart load just the in-progress generation, or the live one if
  // there is no rebuild. Uncollected expired confirmations still affect the root.
  function confirmed() {
    const { active, phase, cycle } = progress;
    return db.prepare(`SELECT seq,token,kind,fingerprint,expiresAt FROM evidence
      WHERE slot=? AND cycle=? AND kind='confirmed'`).iterate(phase === 'delta' ? active : 1 - active, cycle);
  }

  // Never lose a veto just because a rebuild was restarted. Even a staging
  // row from an interrupted generation can be newer than the live row.
  function latest(token) {
    const { active, phase } = progress;
    const live = read.get(active, token);
    if (phase === 'delta') return live;
    const pending = read.get(1 - active, token);
    return pending && (!live || pending.seq > live.seq) ? pending : live;
  }

  return {
    get progress() { return progress; },
    checkFile, remember, apply, lookup, confirmed, latest,
    close(clockFloor) {
      // Preserve local evidence of elapsed time on orderly shutdown. This
      // cannot change the signed issuance time or renew the subscription.
      try {
        if (clockFloor > progress.clockFloor) commit({ ...progress, clockFloor });
      } finally {
        db.close();
      }
    },
  };
}

export function replicaPath(path, mode) {
  check(typeof path === 'string' && path.trim() && path.isWellFormed() && !path.includes('\0')
    && !/^(?:file:|:memory:)/i.test(path) && !/(?:-journal|-wal|-shm|\/)$/i.test(path)
    && (mode === 'create' || mode === 'existing'), 'INVALID_INPUT');
  return resolve(path);
}

export function openReplicaStore(path, mode, pin, display = false) {
  const fresh = mode === 'create';
  const file = replicaPath(path, mode);
  const version = display ? 2 : 1;
  const checkFile = prepare(file, fresh, version);
  checkFile();
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw', { timeout: 100 });
  try {
    const progress = initialize(db, JSON.stringify(pin), fresh, version);
    checkFile();
    db.exec('COMMIT');
    return bind(db, checkFile, progress);
  } catch (error) {
    db.close();
    throw error;
  }
}
