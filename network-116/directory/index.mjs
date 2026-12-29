// EnvoyWork 116, one local public directory. No device registry, account,
// delivery or trade service participates in reads or writes.
import { randomBytes, randomInt } from 'node:crypto';
import { isId, isOwner } from '../core/index.mjs';
import { guardedWrites, witnessPin } from './guard.mjs';
import { createPeopleSearch } from './people.mjs';
import {
  decodeItem, recordEvidence, replication, snapshot, validPair,
} from './replication.mjs';
import { fields, grams, input, parseSearch, searchPage } from './search.mjs';
import {
  activeLimit, checkNewId, checkReserve, ensure, openStore, pageUsage, pressure, protect, refuse, retainedLimit,
} from './storage.mjs';

const maxPerOwner = 256;
const expiryBatch = 8;

function lookup(sql, owner, id, group) {
  if (group) return sql('SELECT * FROM entries WHERE owner=? AND id=? AND pair=?').get(owner, id, group);
  return sql('SELECT * FROM entries WHERE owner=? AND id=?').get(owner, id);
}

function readRecord(sql, { owner, id }, now, evidence) {
  const row = lookup(sql, owner, id);
  if (!row) return { status: 'missing', record: null };
  if (row.state === 'conflict') return { status: 'conflict', record: null };
  if (row.state === 'expired' || (row.deadline !== null && row.deadline <= now)) {
    return { status: 'expired', record: null };
  }
  return { status: row.state, record: evidence.check(row) };
}

// As in network/src/store.mjs, expiry is enforced even beyond the bounded
// cleanup batch. Persist the observed clock floor before releasing the lock.
function expire(sql, catalog, now, submitter, feed) {
  const due = sql(`SELECT * FROM entries
    WHERE state='active' AND deadline IS NOT NULL AND deadline<=?
    ORDER BY deadline LIMIT ?`).all(now, expiryBatch);
  if (!due.length) return 0;
  // A quota refusal would roll this transaction back. Reserve one place
  // in a full cleanup batch for the current owner so a backlog belonging
  // to other owners cannot repeatedly prevent an otherwise valid publish.
  if (submitter && due.length === expiryBatch) {
    const own = sql(`SELECT * FROM entries INDEXED BY by_owner
      WHERE owner=? AND state='active' AND deadline<=? LIMIT 1`).get(submitter, now);
    if (own && !due.some(row => row.slot === own.slot)) due[expiryBatch - 1] = own;
  }
  for (const row of due) {
    const { slot } = row;
    if (feed) snapshot(sql, slot, 'expired', feed.exportItem(row, now));
    sql('DELETE FROM hits WHERE rowid=?').run(slot);
    sql("UPDATE entries SET state='expired', deadline=NULL, payload=NULL WHERE slot=?").run(slot);
  }
  catalog.active -= due.length;
  catalog.floor = now;
  sql('UPDATE catalog SET active=?,floor=? WHERE singleton=1').run(catalog.active, now);
  return due.length;
}

function nextSlot(sql) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const slot = randomInt(1, 2 ** 48);
    if (!sql('SELECT 1 FROM entries WHERE slot=?').get(slot)) return slot;
  }
  refuse('UNAVAILABLE');
}

function admit(sql, catalog, previous, owner, state, guardNew) {
  if (!previous) checkNewId(catalog.retained, state);
  // Existing entries can always shrink to a withdrawal or a conflict.
  if (previous && (state === 'withdrawn' || state === 'conflict')) return;
  if (state === 'active' && previous?.state !== 'active') {
    if (catalog.active >= activeLimit) refuse('CAPACITY');
    const full = sql(`SELECT 1 FROM entries INDEXED BY by_owner
      WHERE owner=? AND state='active' LIMIT 1 OFFSET ?`).get(owner, maxPerOwner - 1);
    if (full) refuse('CAPACITY');
  }
  if (state !== 'withdrawn') {
    const usedPages = checkReserve(sql);
    if (guardNew && !previous && pressure(catalog, usedPages) === 'paused') refuse('CAPACITY');
  }
}

// Both a peer and a portable author can supply the current state after a gap.
// Only replicas may silently ignore a stale write.
function decide(previous, change, now, remote, portable) {
  const { source, proof, digest } = change;
  const { action, version, expiresAt } = source;
  const withdrawing = action === 'withdraw';
  const allowGaps = remote || portable;
  if (proof?.expired && expiresAt > now) refuse('INVALID_RECORD');

  if (previous?.state === 'withdrawn') {
    if (allowGaps && withdrawing && version > previous.version) return 'withdrawn';
    if (remote || (withdrawing && version === previous.version)) return 'retry';
    refuse('CONFLICT');
  }
  // A withdrawal ends the ID even when a later publication arrived first.
  if (allowGaps && withdrawing) return 'withdrawn';
  if (previous && version === previous.version) {
    if (withdrawing) return 'withdrawn';
    if (previous.state === 'conflict') {
      if (remote) return 'retry';
      refuse('CONFLICT');
    }
    if (proof?.conflict || !digest.equals(previous.digest)) return 'conflict';
    return 'retry';
  }
  if (previous && version < previous.version) {
    if (remote) return 'retry';
    refuse('CONFLICT');
  }
  if (!allowGaps) {
    const expected = (previous?.version ?? 0) + 1;
    if (version !== expected || (!previous && withdrawing)) refuse('CONFLICT');
  }
  if (withdrawing) return 'withdrawn';
  if (proof?.conflict) return 'conflict';
  return expiresAt !== null && expiresAt <= now ? 'expired' : 'active';
}

function planChange(sql, catalog, now, change, { remote, mesh, portable, storeGuard, evidence }) {
  const { owner, id, pair } = change.source;
  const previous = lookup(sql, owner, id, mesh ? pair : undefined);
  const state = decide(previous, change, now, remote, portable);
  if (state === 'retry') {
    if (previous.payload !== null) evidence.check(previous);
    else if (pair || portable) evidence.previousProof(sql, previous, now);
    return { state };
  }

  admit(sql, catalog, previous, owner, state, storeGuard && !remote);
  if (catalog.revision >= Number.MAX_SAFE_INTEGER) refuse('CAPACITY');
  const proof = (pair || portable) && evidence.stateProof(sql, previous, change, state, now);
  return { state, proof, previous };
}

function applyChange(sql, catalog, now, change, options) {
  const { state, proof, previous } = planChange(sql, catalog, now, change, options);
  if (state === 'retry') return state;
  const { mesh } = options;
  const { source, record, digest } = change;
  const { owner, id, version, pair } = source;
  const slot = previous?.slot ?? nextSlot(sql);
  if (previous?.state === 'active') {
    sql('DELETE FROM hits WHERE rowid=?').run(slot);
    catalog.active--;
  }
  const payload = state === 'active' || state === 'withdrawn' ? JSON.stringify(record) : null;
  const deadline = state === 'active' ? source.expiresAt : null;
  catalog.revision++;
  const values = [version, catalog.revision, state, deadline, digest, payload];
  if (previous) {
    sql(`UPDATE entries SET version=?,revision=?,state=?,deadline=?,digest=?,payload=?
      WHERE slot=?`).run(...values, slot);
  } else {
    catalog.retained++;
    if (mesh) {
      sql(`INSERT INTO entries(slot,owner,id,pair,version,revision,state,deadline,digest,payload)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(slot, owner, id, pair, ...values);
    } else {
      sql(`INSERT INTO entries(slot,owner,id,version,revision,state,deadline,digest,payload)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(slot, owner, id, ...values);
    }
  }
  if (state === 'active') {
    sql('INSERT INTO hits(rowid,grams) VALUES(?,?)').run(slot, grams(source));
    catalog.active++;
  }
  // An already-expired import never passes through the active-row sweep.
  // Record that time floor too, so a backward clock step cannot strand it.
  if (state === 'expired') catalog.floor = now;
  sql('UPDATE catalog SET active=?,retained=?,revision=?,floor=? WHERE singleton=1')
    .run(catalog.active, catalog.retained, catalog.revision, catalog.floor);
  if (pair || options.portable) snapshot(sql, slot, state, proof);
  if (state === 'active' || state === 'expired' || (!previous && state === 'conflict')) checkReserve(sql);
  return state;
}

export function catalogOptions(options, index = false) {
  const allowed = ['path', 'existing', 'storeGuard', 'sessionLimit'];
  if (!index) allowed.push('pair', 'witness');
  fields(options, allowed);
  input(Object.hasOwn(options, 'path'));
  const existing = Object.hasOwn(options, 'existing') ? options.existing : false;
  const storeGuard = Object.hasOwn(options, 'storeGuard') ? options.storeGuard : false;
  const sessionLimit = Object.hasOwn(options, 'sessionLimit') ? options.sessionLimit : 4096;
  input(typeof existing === 'boolean' && typeof storeGuard === 'boolean');
  input(sessionLimit === 4096 || sessionLimit === 8192);
  return { existing, storeGuard, sessionLimit, witness: undefined };
}

export function openDirectory(options) {
  return protect(() => {
    const settings = catalogOptions(options);
    const pair = Object.hasOwn(options, 'pair') ? options.pair : undefined;
    input(pair === undefined || validPair(pair));
    if (Object.hasOwn(options, 'witness')) {
      input(pair !== undefined);
      settings.witness = witnessPin(options.witness);
    }
    const store = openStore(options.path, { pair, existing: settings.existing, witness: settings.witness });
    return attachCatalog(store, { ...settings, pair });
  });
}

// Only legacy mesh entries use the pair as a third key column. Portable
// indexes share the catalog and feed without inventing a group identity.
export function attachCatalog(store, { pair, storeGuard, sessionLimit, witness, decodeIndex, portable }) {
  try {
    const mesh = store.index === 'mesh';
    ensure(Boolean(store.nodeKey) === (typeof decodeIndex === 'function'));
    ensure((store.index === 'portable') === Boolean(portable));
    const evidence = recordEvidence(pair, portable);
    const feedEvidence = store.epoch ? evidence : undefined;
    const rules = { mesh, portable: Boolean(portable), storeGuard, evidence };
    const cursorKey = randomBytes(32);
    const peopleEpoch = randomBytes(16).toString('base64url');
    let peopleSearch = createPeopleSearch(peopleEpoch, pair, sessionLimit);
    let timer;
    let cleanupFailures = 0;

    function transact(operation) {
      return store.transaction(false, (sql, catalog) => {
        const now = Math.max(Date.now(), catalog.floor);
        const cleaned = expire(sql, catalog, now, null, feedEvidence);
        return operation(sql, catalog, now, cleaned);
      });
    }

    function prepare(change, remote) {
      return store.transaction(false, (sql, catalog) => {
        const now = Math.max(Date.now(), catalog.floor);
        // Independent deadline maintenance is bounded to one batch per
        // submission. The proposed change itself is never written here.
        expire(sql, catalog, now, change.source.owner, feedEvidence);
        return planChange(sql, catalog, now, change, { ...rules, remote }).proof;
      });
    }

    function apply(sql, catalog, change, now, remote) {
      if (!witness) expire(sql, catalog, now, change.source.owner, feedEvidence);
      return applyChange(sql, catalog, now, change, { ...rules, remote });
    }

    function applyReplica(sql, catalog, item, lane) {
      const now = Math.max(Date.now(), catalog.floor);
      const change = decodeIndex ? decodeIndex(item, now) : decodeItem(item, pair);
      if ((change.source.action === 'withdraw') !== (lane === 'withdraw')) refuse('INVALID_RECORD');
      apply(sql, catalog, change, now, true);
    }

    function write(item, remote) {
      const { state, source } = store.transaction(true, (sql, catalog) => {
        const now = Math.max(Date.now(), catalog.floor);
        const change = remote && decodeIndex ? decodeIndex(item, now) : item;
        return { state: apply(sql, catalog, change, now, remote), source: change.source };
      });
      if (remote) return;
      // Commit the suspension before returning a conflict to the author.
      if (state === 'conflict') refuse('CONFLICT');
      const { owner, id, version, action } = source;
      return { status: action === 'withdraw' ? 'withdrawn' : 'stored', owner, id, version };
    }

    function submit(record) {
      return protect(() => write(decodeItem({ record }, pair, portable?.verify), false));
    }

    function merge(item) {
      return protect(() => write(decodeIndex ? item : decodeItem(item, pair), true));
    }

    function read(key) {
      return protect(() => {
        fields(key, ['owner', 'id']);
        input(Object.hasOwn(key, 'owner') && Object.hasOwn(key, 'id') && isOwner(key.owner) && isId(key.id));
        return transact((sql, catalog, now) => readRecord(sql, key, now, evidence));
      });
    }

    // A failed expiry commit must not advance an in-memory rotation. If
    // cleanup wrote anything, wait for its commit before allocating a page.
    function findPeople(query) {
      let observed;
      const result = transact((sql, catalog, now, cleaned) => {
        if (!cleaned) return peopleSearch(sql, catalog, now, query);
        observed = now;
        return null;
      });
      return result ?? store.transaction(false, (sql, catalog) =>
        peopleSearch(sql, catalog, Math.max(observed, catalog.floor), query));
    }

    function search(request) {
      return protect(() => {
        const query = parseSearch(request);
        if (query.mode === 'people') {
          input(!portable);
          return findPeople(query);
        }
        return transact((sql, catalog, now) =>
          searchPage(sql, cursorKey, query, now, catalog.revision, evidence.check));
      });
    }

    // Observation must not trigger expiry. Count retained physical entries
    // including the pending cleanup backlog until its transaction commits.
    function usage() {
      return protect(() => store.transaction(false, (sql, { active, retained }) => {
        const pages = pageUsage(sql);
        return {
          active, activeLimit, retained, retainedLimit, ...pages,
          level: pressure({ active, retained }, pages.usedPages),
          cleanupFailures, ...peopleSearch.usage(),
        };
      }));
    }

    // One transaction per tick. A refused foreground write can roll back its
    // cleanup, so a backlog must also make progress without a successful read.
    function maintain() {
      let delay = 1000;
      try {
        const cleaned = transact((_sql, _catalog, _now, count) => count);
        if (cleaned === expiryBatch) delay = 50;
      } catch {
        cleanupFailures++;
      }
      timer = setTimeout(maintain, delay).unref();
    }

    function close() {
      clearTimeout(timer);
      protect(store.close);
      peopleSearch = null;
    }

    const common = { search, close, peopleEpoch, usage };
    const feed = replication({
      store, evidence, transact, merge, applyReplica: pair && !witness ? applyReplica : undefined,
    });
    if (storeGuard) timer = setTimeout(maintain, 1000).unref();
    if (portable) return { ...common, submit, read, merge, changes: feed.changes, applyReplica };
    if (mesh) return { ...common, merge, changes: feed.changes, applyReplica };
    if (witness) {
      const guarded = guardedWrites(pair, witness, prepare, write);
      return Object.freeze({ ...common, read, ...feed, ...guarded, witness });
    }
    return { ...common, submit, read, ...(pair ? feed : {}) };
  } catch (error) {
    store.close();
    throw error;
  }
}
