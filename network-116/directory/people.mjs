// The index narrows the search only. Ranking and expansion use the same
// per-post matcher as the assistant. Rotation owns all ordering and retries.
import { createHmac, randomBytes } from 'node:crypto';
import { peopleMatch } from '../core/people.mjs';
import { checkedRecord } from './replication.mjs';
import { createRotation } from './rotation.mjs';
import { candidates } from './search.mjs';
import { refuse } from './storage.mjs';

const scanLimit = 16_384;
const byteLimit = 64 * 1024 * 1024;
const cacheKeys = 64;
const cacheRefs = 32_768;
const cacheLifetime = 120_000;

// Each quoted FTS token is necessary within its own alternative only.
// Never combine separate terms into a phrase or require a preferred word.
function expression(groups) {
  return groups.map(group => {
    const alternatives = group.map(term => '(' + candidates([term]) + ')');
    return '(' + alternatives.join(' OR ') + ')';
  }).join(' AND ');
}

function indexed(sql, query) {
  if (query.owner) {
    return sql(`SELECT * FROM entries INDEXED BY by_owner
      WHERE owner=? AND state='active' LIMIT ?`).iterate(query.owner, scanLimit + 1);
  }
  return sql(`SELECT e.* FROM hits CROSS JOIN entries e ON e.slot=hits.rowid
    WHERE hits MATCH ? LIMIT ?`).iterate(expression(query.must), scanLimit + 1);
}

function live(row, now) {
  return row?.state === 'active' && (row.deadline === null || row.deadline > now);
}

function collect(sql, query, now) {
  const best = new Map();
  let scanned = 0;
  let bytes = 0;
  let until = now + cacheLifetime;
  for (const row of indexed(sql, query)) {
    if (++scanned > scanLimit) refuse('CAPACITY');
    if (row.payload !== null) bytes += Buffer.byteLength(row.payload);
    if (bytes > byteLimit) refuse('CAPACITY');
    if (!live(row, now)) continue;

    // Stored posts were verified at ingestion. Only selected posts leave
    // this directory, after a fresh signature and revision check below.
    const match = peopleMatch(JSON.parse(row.payload).body, query);
    if (!match) continue;
    const { slot, revision, owner, id, deadline, pair } = row;
    const { rank } = match;
    if (deadline !== null) until = Math.min(until, deadline);
    // One address can use the same post ID in different original groups.
    // Expansion retains every distinct slot. A tie only selects this
    // address's representative and never breaks a tie between addresses.
    const key = query.owner ? slot : owner;
    const current = best.get(key);
    if (!current || rank > current.rank || (rank === current.rank
        && (id < current.id || (id === current.id && pair < current.pair)))) {
      const ref = { slot, revision, owner, id, rank };
      if (pair) ref.pair = pair;
      best.set(key, Object.freeze(ref));
    }
  }
  const refs = [...best.values()];
  // Rotation's stable owner expansion sorts by rank, then by id.
  if (query.owner && refs[0]?.pair) refs.sort((a, b) => a.pair < b.pair ? -1 : a.pair > b.pair ? 1 : 0);
  return { refs: Object.freeze(refs), until };
}

// A cache miss can recompute membership without changing rotation state.
// Keep no request IDs, text, search terms, signatures or exposure counts.
function createCache() {
  const secret = randomBytes(32);
  const entries = new Map();
  let size = 0;

  function drop(key) {
    size -= entries.get(key).refs.length;
    entries.delete(key);
  }

  return function references(sql, query, now, revision) {
    const version = sql('PRAGMA data_version').get().data_version;
    for (const [key, entry] of entries) {
      if (entry.revision !== revision || entry.version !== version
          || now < entry.since || now >= entry.until) drop(key);
    }
    const key = createHmac('sha256', secret)
      .update(JSON.stringify([query.must, query.prefer, query.owner])).digest('base64url');
    let entry = entries.get(key);
    if (entry) {
      entries.delete(key);
    } else {
      entry = { ...collect(sql, query, now), revision, version, since: now };
      while (entries.size >= cacheKeys || size + entry.refs.length > cacheRefs) {
        drop(entries.keys().next().value);
      }
      size += entry.refs.length;
    }
    entries.set(key, entry);
    return entry.refs;
  };
}

function resolve(sql, query, ref, now, pair) {
  const row = sql('SELECT * FROM entries WHERE slot=?').get(ref.slot);
  if (!live(row, now) || row.revision !== ref.revision
      || row.owner !== ref.owner || row.id !== ref.id || row.pair !== ref.pair) return null;
  const record = checkedRecord(row, pair);
  return peopleMatch(record.body, query)?.rank === ref.rank ? record : null;
}

export function createPeopleSearch(epoch, pair, sessionLimit = 4096) {
  const rotation = createRotation(epoch, sessionLimit);
  const references = createCache();
  function peopleSearch(sql, catalog, now, query) {
    const { records, cursor } = rotation.page({
      query, now,
      collect: () => references(sql, query, now, catalog.revision),
      resolve: ref => resolve(sql, query, ref, now, pair),
    });
    return { mode: 'people', requestId: query.requestId, records, cursor };
  }
  peopleSearch.usage = rotation.usage;
  return peopleSearch;
}
