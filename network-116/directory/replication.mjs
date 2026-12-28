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
  // verifyPost returns a copy in canonical key order for either protocol.
  return createHash('sha256').update(JSON.stringify(body)).digest();
}

// Both the one-group verifier and the mesh verifier return canonical copies.
// Convert those copies to one internal state transition, without re-signing.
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
export function decodeItem(item, pair) {
  try {
    fields(item, ['record', 'expired', 'conflict']);
    ensure(Object.keys(item).length === 1);
    if (Object.hasOwn(item, 'record')) {
      const body = verifyPost(item.record);
      ensure(body.pair === pair);
      return verifiedChange({ record: { body, signature: item.record.signature } });
    }
    ensure(pair);
    return verifiedChange(checkedProof(item, pair));
  } catch {
    refuse('INVALID_RECORD');
  }
}

export function checkedRecord(row, pair = row.pair, record = JSON.parse(row.payload)) {
  const body = verifyPost(record);
  ensure(body.pair === pair && samePost(body, row));
  ensure(body.action === (row.state === 'withdrawn' ? 'withdraw' : 'publish'));
  ensure((body.expiresAt ?? null) === row.deadline && fingerprint(body).equals(row.digest));
  return record;
}

function storedProof(row, pair, now) {
  const proof = checkedProof(JSON.parse(row.proof), pair);
  const head = proof.expired ?? proof.conflict[0];
  ensure(samePost(head, row) && Buffer.from(head.digest, 'base64url').equals(row.digest));
  if (proof.expired) ensure(row.state === 'expired' && head.expiresAt <= now);
  else ensure(row.state === 'conflict');
  return proof;
}

export function previousProof(sql, row, pair, now) {
  const stored = sql('SELECT proof FROM snapshots WHERE slot=?').get(row.slot);
  ensure(stored?.proof);
  return storedProof({ ...row, proof: stored.proof }, pair, now);
}

export function stateProof(sql, previous, change, state, pair, now) {
  if (state === 'expired') return change.proof ?? { expired: toHead(change.record) };
  if (state !== 'conflict') return null;
  if (change.proof?.conflict) return change.proof;
  // Two competing signed bodies become two heads. Do not keep either text.
  const prior = previous.state === 'expired'
    ? previousProof(sql, previous, pair, now).expired
    : toHead(checkedRecord(previous, pair));
  const other = change.proof?.expired ?? toHead(change.record);
  // The first head must correspond to the digest persisted in entries.
  return { conflict: [other, prior] };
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

function exportItem(row, pair, now) {
  if (row.state === 'conflict' || row.state === 'expired') return storedProof(row, pair, now);
  const record = checkedRecord(row, pair);
  // The bounded expiration sweep may not yet have reached this row.
  if (row.deadline !== null && row.deadline <= now) return { expired: toHead(record) };
  return { record };
}

export function replication({ store, pair, transact, merge }) {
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
          return exportItem(row, pair ?? row.pair, now);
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
      const { lane, epoch, after } = parseCheckpoint(request);
      store.transaction(true, sql => {
        const result = sql('UPDATE lanes SET epoch=?,after=? WHERE lane=?').run(epoch, after, lane);
        ensure(result.changes === 1);
      });
    });
  }

  return { changes, merge, progress, checkpoint };
}

export function parseCheckpoint(request) {
  fields(request, ['lane', 'epoch', 'after']);
  const { lane, epoch, after } = request;
  input(laneName(lane) && sequence(after) && (epoch === null ? after === 0 : epochId(epoch)));
  return { lane, epoch, after };
}
