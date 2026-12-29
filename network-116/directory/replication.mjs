// Server-side peer protocol. No networking here: the configured synchronizer
// owns transport, ordering of lanes and the decision to commit a checkpoint.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { toHead, verifyHead, verifyPost } from '../core/index.mjs';
import { fields, input } from './search.mjs';
import { ensure, protect, refuse } from './storage.mjs';

const laneName = value => value === 'withdraw' || value === 'state';
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const epochId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);

export function validPair(value) {
  return typeof value === 'string' && value.length === 43
    && Buffer.from(value, 'base64url').toString('base64url') === value;
}

function fingerprint(body) {
  // Each signature verifier returns a copy in canonical key order.
  return createHash('sha256').update(JSON.stringify(body)).digest();
}

// Convert a verified copy to one internal transition without re-signing.
export function verifiedChange(item) {
  if (item.record) {
    const { body } = item.record;
    return { source: body, record: item.record, digest: fingerprint(body) };
  }
  const source = item.expired ?? item.conflict[0];
  return { source, proof: item, digest: Buffer.from(source.digest, 'base64url') };
}

function samePost(a, b) {
  return a.owner === b.owner && a.id === b.id && a.version === b.version;
}

function publishedHead(value, pair) {
  const head = verifyHead(value);
  ensure(head.pair === pair && head.action === 'publish');
  return head;
}

function checkedProof(item, pair) {
  if (Object.hasOwn(item, 'expired')) {
    const head = publishedHead(item.expired, pair);
    ensure(head.expiresAt !== null);
    return { expired: head };
  }
  const list = item.conflict;
  ensure(!types.isProxy(list) && Array.isArray(list) && list.length === 2
    && Object.getPrototypeOf(list) === Array.prototype && Reflect.ownKeys(list).length === 3);
  const heads = [0, 1].map(index => {
    const property = Object.getOwnPropertyDescriptor(list, index);
    ensure(property?.enumerable && Object.hasOwn(property, 'value'));
    return publishedHead(property.value, pair);
  });
  ensure(samePost(...heads) && heads[0].digest !== heads[1].digest);
  return { conflict: heads };
}

// Direct submissions are always wrapped by the caller in {record}. Only
// merge accepts a remote expired/conflict proof. Never trust a peer's version
// number, even for a change that would be ignored as a duplicate.
export function decodeItem(item, pair, verify = verifyPost) {
  try {
    fields(item, ['record', 'expired', 'conflict']);
    ensure(Object.keys(item).length === 1);
    if (Object.hasOwn(item, 'record')) {
      const body = verify(item.record);
      ensure(body.pair === pair);
      return verifiedChange({ record: { body, signature: item.record.signature } });
    }
    ensure(pair);
    return verifiedChange(checkedProof(item, pair));
  } catch {
    refuse('INVALID_RECORD');
  }
}

export function checkedRecord(row, pair = row.pair, record = JSON.parse(row.payload), verify = verifyPost) {
  const body = verify(record);
  ensure(body.pair === pair && samePost(body, row));
  ensure(body.action === (row.state === 'withdrawn' ? 'withdraw' : 'publish'));
  ensure((body.expiresAt ?? null) === row.deadline && fingerprint(body).equals(row.digest));
  return record;
}

// Bind every read and export to the verifier selected at open. A stored
// payload cannot choose its own signature domain or introduce a pair.
export function recordEvidence(pair, portable) {
  const head = portable?.head ?? toHead;
  const check = (row, record) => checkedRecord(row, pair, record, portable?.verify);

  function storedProof(row, now) {
    const item = JSON.parse(row.proof);
    const proof = portable ? portable.verifyItem(item, 'state', now) : checkedProof(item, pair ?? row.pair);
    const first = proof.expired ?? proof.conflict[0];
    ensure(samePost(first, row) && Buffer.from(first.digest, 'base64url').equals(row.digest));
    if (proof.expired) ensure(row.state === 'expired' && first.expiresAt <= now);
    else ensure(row.state === 'conflict');
    return proof;
  }

  function previousProof(sql, row, now) {
    const stored = sql('SELECT proof FROM snapshots WHERE slot=?').get(row.slot);
    ensure(stored?.proof);
    return storedProof({ ...row, proof: stored.proof }, now);
  }

  function stateProof(sql, previous, change, state, now) {
    if (state === 'expired') return change.proof ?? { expired: head(change.record) };
    if (state !== 'conflict') return null;
    if (change.proof?.conflict) return change.proof;
    // Two competing signed bodies become two heads. Do not keep either text.
    const prior = previous.state === 'expired'
      ? previousProof(sql, previous, now).expired
      : head(check(previous));
    const other = change.proof?.expired ?? head(change.record);
    // The first head must correspond to the digest persisted in entries.
    return { conflict: [other, prior] };
  }

  function exportItem(row, now) {
    if (row.state === 'conflict' || row.state === 'expired') return storedProof(row, now);
    const record = check(row);
    // The bounded expiration sweep may not yet have reached this row.
    if (row.deadline !== null && row.deadline <= now) return { expired: head(record) };
    return { record };
  }

  return { check, previousProof, stateProof, exportItem };
}

// One live index entry per post, even across many versions. Moving it to
// another lane drops the old position. Gaps are intentional, not events.
export function snapshot(sql, slot, state, proof) {
  const lane = state === 'withdrawn' ? 'withdraw' : 'state';
  const next = sql(`UPDATE lanes SET issued=issued+1
    WHERE lane=? AND issued<9007199254740991 RETURNING issued`).get(lane);
  if (!next) refuse('CAPACITY');
  sql(`INSERT INTO snapshots(slot,lane,position,proof) VALUES(?,?,?,?)
    ON CONFLICT(slot) DO UPDATE SET
      lane=excluded.lane, position=excluded.position, proof=excluded.proof`)
    .run(slot, lane, next.issued, proof ? JSON.stringify(proof) : null);
}

// The receiver alone knows which turn ends a page. Never derive a checkpoint
// from the prefix length: snapshots can move across lanes and leave gaps.
export function mergeTurn(store, apply, items, lane, request, save) {
  input(laneName(lane) && !types.isProxy(items) && Array.isArray(items)
    && Object.getPrototypeOf(items) === Array.prototype && items.length >= 1 && items.length <= 4
    && Reflect.ownKeys(items).length === items.length + 1);
  const end = request === undefined ? null : parseCheckpoint(request);
  if (end) input(end.lane === lane && end.epoch !== null && end.after > 0);

  const failure = store.transaction(true, (sql, catalog) => {
    // A rejected item must not undo a prior withdrawal. Roll back just that
    // item (including its expiry sweep) and commit the prefix before failing.
    // If SQLite aborts the transaction itself, rollback/commit errors escape.
    const steps = items.length + (end ? 1 : 0);
    for (let i = 0; i < steps; i++) {
      if (i) sql('SAVEPOINT replica').run();
      try {
        if (i === items.length) save(sql, end);
        else {
          const entry = Object.getOwnPropertyDescriptor(items, i);
          input(entry?.enumerable && Object.hasOwn(entry, 'value'));
          apply(sql, catalog, entry.value, lane);
        }
      } catch (error) {
        if (!i) throw error;
        sql('ROLLBACK TO replica').run();
        sql('RELEASE replica').run();
        return { error };
      }
      if (i) sql('RELEASE replica').run();
    }
  });
  if (failure) throw failure.error;
}

function saveProgress(sql, { lane, epoch, after }) {
  const result = sql('UPDATE lanes SET epoch=?,after=? WHERE lane=?').run(epoch, after, lane);
  ensure(result.changes === 1);
}

export function replication({ store, evidence, transact, merge, applyReplica }) {
  function changes(request) {
    return protect(() => {
      fields(request, ['lane', 'after', 'limit']);
      const { lane, after, limit } = request;
      input(laneName(lane) && sequence(after) && Number.isInteger(limit) && limit >= 1 && limit <= 32);
      return transact((sql, catalog, now) => {
        const rows = sql(`SELECT s.position,s.proof,e.* FROM snapshots s
          CROSS JOIN entries e ON e.slot=s.slot
          WHERE s.lane=? AND s.position>? ORDER BY s.position LIMIT ?`).all(lane, after, limit + 1);
        const more = rows.length > limit;
        if (more) rows.pop();
        const items = rows.map(row => {
          ensure((lane === 'withdraw') === (row.state === 'withdrawn'));
          return evidence.exportItem(row, now);
        });
        return { epoch: store.epoch, lane, next: rows.at(-1)?.position ?? after, more, items };
      });
    });
  }

  function progress(lane) {
    return protect(() => {
      input(laneName(lane));
      return store.transaction(false, sql => {
        const { epoch, after } = sql('SELECT epoch,after FROM lanes WHERE lane=?').get(lane);
        ensure(sequence(after) && (epoch === null ? after === 0 : epochId(epoch)));
        return { epoch, after };
      });
    });
  }

  function checkpoint(request) {
    return protect(() => {
      const value = parseCheckpoint(request);
      store.transaction(true, sql => saveProgress(sql, value));
    });
  }

  function mergeBatch(items, lane, request) {
    return protect(() => mergeTurn(store, applyReplica, items, lane, request, saveProgress));
  }

  return { changes, merge, progress, checkpoint, ...(applyReplica ? { mergeBatch } : {}) };
}

export function parseCheckpoint(request) {
  fields(request, ['lane', 'epoch', 'after']);
  const { lane, epoch, after } = request;
  input(laneName(lane) && sequence(after) && (epoch === null ? after === 0 : epochId(epoch)));
  return { lane, epoch, after };
}
