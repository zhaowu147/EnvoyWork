// One instance per open directory. The directory owns matching and verification.
// Only short-lived orders, record references and opaque query bindings live here.
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { refuse } from './storage.mjs';

const lifetime = 120_000;
const clockSkew = 30_000;
const maxCandidates = 16_384;
const maxPages = 32_768;
const maxReferences = 262_144;
const chunkSize = 128;
const segment = /^[A-Za-z0-9_-]{21}[AQgw]$/;

function input(valid) {
  if (!valid) refuse('INVALID_INPUT');
}

function capacity(available) {
  if (!available) refuse('CAPACITY');
}

function expiry(query, epoch, now) {
  input(typeof query.requestId === 'string' && query.requestId.length === 59);
  const [generation, stamp, nonce] = query.requestId.split('.');
  input(generation === epoch && /^[0-9]{13}$/.test(stamp) && segment.test(nonce));
  const issued = Number(stamp);
  input(issued <= now + clockSkew && now < issued + lifetime);
  return issued + lifetime;
}

// Fisher-Yates on a fresh array, never on the index's or a session's array.
function shuffle(order) {
  for (let i = order.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function snapshot(ref) {
  if (Object.isFrozen(ref)) return ref;
  const { slot, revision, owner, id, rank } = ref;
  return { slot, revision, owner, id, rank };
}

function samePost(a, b) {
  return a.slot === b.slot && a.revision === b.revision && a.id === b.id;
}

// A single updated representative must not pin a second full order for all
// the other addresses. Sessions share every unchanged chunk across edits.
function pack(rows) {
  const chunks = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    chunks.push(rows.slice(i, i + chunkSize));
  }
  return { chunks, length: rows.length };
}

function at(order, index) {
  return order.chunks[Math.floor(index / chunkSize)][index % chunkSize];
}

function refresh(order, members) {
  if (order.length !== members.size) return null;
  let chunks;
  for (const [i, chunk] of order.chunks.entries()) {
    let changed = false;
    for (const ref of chunk) {
      const current = members.get(ref.owner);
      if (!current) return null;
      if (!samePost(ref, current)) changed = true;
    }
    if (changed) {
      chunks ??= order.chunks.slice();
      chunks[i] = chunk.map(ref => members.get(ref.owner));
    }
  }
  return chunks ? { chunks, length: order.length } : order;
}

function regroup(rows, pool) {
  // The directory reuses its frozen match array while the index is unchanged.
  // The weak reference never pins a discarded index cache entry.
  if (pool?.source?.deref() === rows) return { source: pool.source, groups: pool.groups };

  const byRank = new Map();
  const seen = new Set();
  let immutable = Object.isFrozen(rows);
  for (const row of rows) {
    input(Number.isInteger(row.rank) && row.rank >= 0 && row.rank <= 80 && !seen.has(row.owner));
    seen.add(row.owner);
    immutable &&= Object.isFrozen(row);
    if (!byRank.has(row.rank)) byRank.set(row.rank, new Map());
    byRank.get(row.rank).set(row.owner, snapshot(row));
  }

  const prior = new Map(pool?.groups.map(group => [group.rank, group]));
  const groups = [];
  for (const [rank, members] of byRank) {
    const old = prior.get(rank);
    const order = old && refresh(old.order, members);
    if (order) {
      groups.push({ rank, order, offset: old.offset });
    } else {
      groups.push({ rank, order: pack(shuffle([...members.values()])), offset: 0 });
    }
  }
  groups.sort((a, b) => b.rank - a.rank);
  return { groups, source: immutable ? new WeakRef(rows) : null };
}

function batch(limit, resolve) {
  const records = [];
  const refs = [];
  return {
    records, refs,
    get full() { return refs.length === limit; },
    take(ref) {
      const record = resolve(ref);
      if (record === null) return false;
      records.push(record);
      refs.push(ref);
      return true;
    },
  };
}

// An order can be shared by many independently paged queries. The unconsumed
// range may wrap once to cover the prefix preceding this query's first batch.
function append(ranges, order, from, until) {
  if (from < until) ranges.push({ order, from, until });
}

function draw(order, offset, page, blocked) {
  let end = offset;
  const picked = [];
  const deferred = [];
  while (!page.full && end < order.length) {
    const ref = at(order, end++);
    if (blocked?.has(ref) || !page.take(ref)) deferred.push(ref);
    else picked.push(ref);
  }
  // Only returned positions count. Put skipped entries first in the remainder
  // of the public round, preserving their relative order for the next query.
  if (deferred.length && picked.length) {
    const rows = order.chunks.flat();
    order = pack(rows.slice(0, offset).concat(picked, deferred, rows.slice(end)));
  }
  return { order, offset: offset + picked.length, end };
}

function firstGroup(group, page, ranges) {
  let { rank, order, offset } = group;
  if (offset === order.length) {
    order = pack(shuffle(order.chunks.flat()));
    offset = 0;
  }
  const first = draw(order, offset, page);
  if (page.full || offset === 0) {
    append(ranges, order, first.end, offset + order.length);
    return { rank, order: first.order, offset: first.offset };
  }

  // This batch crosses the round boundary. Keep addresses already considered
  // in the old suffix out of this query only, not out of the next public round.
  const rows = order.chunks.flat();
  const blocked = new Set(rows.slice(offset));
  const fresh = shuffle(rows);
  const second = draw(pack(fresh), 0, page, blocked);
  const tail = fresh.slice(second.end).filter(ref => !blocked.has(ref));
  append(ranges, pack(tail), 0, tail.length);
  return { rank, order: second.order, offset: second.offset };
}

function initial(rows, owner, pool, page) {
  capacity(rows.length <= maxCandidates);
  const ranges = [];
  if (owner !== null) {
    const order = rows.map(snapshot).sort((a, b) =>
      b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let end = 0;
    while (!page.full && end < order.length) page.take(order[end++]);
    append(ranges, pack(order), end, order.length);
    return { ranges };
  }
  const { source, groups } = regroup(rows, pool);
  const next = groups.map(group => firstGroup(group, page, ranges));
  return { ranges, pool: { source, groups: next } };
}

function advance(session, page) {
  let { part, index } = session;
  while (part < session.ranges.length && !page.full) {
    const { order, from, until } = session.ranges[part];
    page.take(at(order, (from + index++) % order.length));
    if (from + index === until) {
      part++;
      index = 0;
    }
  }
  return { part, index };
}

function cursor() {
  return randomBytes(24).toString('base64url');
}

// Sessions may arrive out of timestamp order. A refreshed pool removes its
// old deadline immediately, so the heap never grows with the refresh rate.
function deadlines() {
  const heap = [];

  function place(index, entry) {
    heap[index] = entry;
    entry.position = index;
  }

  function insert(index, entry) {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (heap[parent].expires <= entry.expires) break;
      place(index, heap[parent]);
      index = parent;
    }
    place(index, entry);
  }

  function remove(entry) {
    let index = entry.position;
    const last = heap.pop();
    if (last === entry) return;
    while (2 * index + 1 < heap.length) {
      let child = 2 * index + 1;
      if (child + 1 < heap.length && heap[child + 1].expires < heap[child].expires) child++;
      if (last.expires <= heap[child].expires) break;
      place(index, heap[child]);
      index = child;
    }
    insert(index, last);
  }

  return {
    add(entry) { insert(heap.length, entry); },
    first() { return heap[0]; },
    remove,
  };
}

export function createRotation(epoch, sessionLimit = 4096) {
  input(sessionLimit === 4096 || sessionLimit === 8192);
  input(typeof epoch === 'string' && segment.test(epoch));
  const secret = randomBytes(32);
  const pools = new Map();
  const sessions = new Map();
  const uses = new Map();
  let references = 0;
  let pageCount = 0;
  let clock = 0;
  const pending = deadlines();

  function digest(parts) {
    return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
  }

  function retain(blocks) {
    const chunks = blocks.flatMap(block => block.order.chunks);
    let extra = 0;
    for (const chunk of new Set(chunks)) if (!uses.has(chunk)) extra += chunk.length;
    capacity(references + extra <= maxReferences);
    references += extra;
    for (const chunk of chunks) uses.set(chunk, (uses.get(chunk) ?? 0) + 1);
  }

  function release(blocks) {
    for (const chunk of blocks.flatMap(block => block.order.chunks)) {
      const count = uses.get(chunk);
      if (count > 1) uses.set(chunk, count - 1);
      else {
        uses.delete(chunk);
        references -= chunk.length;
      }
    }
  }

  function sweep() {
    while (pending.first()?.expires <= clock) {
      const entry = pending.first();
      pending.remove(entry);
      if (entry.pages) {
        sessions.delete(entry.id);
        pageCount -= entry.pages.size;
        release(entry.ranges);
      } else {
        pools.delete(entry.key);
        release(entry.groups);
      }
    }
  }

  function begin(query, collect, page, key, binding, expires) {
    input(query.cursor === null);
    capacity(sessions.size < sessionLimit && pageCount < maxPages);
    const previous = query.owner === null ? pools.get(key) : undefined;
    const { ranges, pool } = initial(collect(), query.owner, previous, page);
    const next = ranges.length ? cursor() : null;
    const pages = new Map([[null, { refs: page.refs, next }]]);
    const session = { id: query.requestId, binding, expires, pages, next, ranges, part: 0, index: 0 };

    // No callback, random generation or capacity check after publishing starts.
    if (pool?.groups.length && !previous) capacity(pools.size < sessionLimit);
    retain(ranges.concat(pool?.groups ?? []));
    if (previous) {
      pending.remove(previous);
      release(previous.groups);
      pools.delete(key);
    }
    if (pool?.groups.length) {
      const active = { ...pool, key, expires: clock + lifetime };
      pools.set(key, active);
      pending.add(active);
    }
    sessions.set(query.requestId, session);
    pending.add(session);
    pageCount++;
    return { records: page.records, cursor: next };
  }

  function resume(session, token, page) {
    const old = session.pages.get(token);
    input(old || (token !== null && token === session.next));
    if (!old) capacity(pageCount < maxPages);

    // Re-resolve assigned references first. All pages draw replacements from
    // the same as-yet-unassigned suffix, never from a sibling's allocation.
    if (old) for (const ref of old.refs) page.take(ref);
    const { part, index } = advance(session, page);
    const more = part < session.ranges.length;
    let next = old ? old.next : (more ? cursor() : null);
    if (!more && next === session.next) next = null;

    session.part = part;
    session.index = index;
    session.pages.set(token, { refs: page.refs, next });
    if (!old) {
      session.next = next;
      pageCount++;
    }
    return { records: page.records, cursor: next };
  }

  return {
    usage() {
      return { sessionLimit, sessions: sessions.size, pools: pools.size, pages: pageCount, references };
    },
    page({ query, now, collect, resolve }) {
      input(Number.isSafeInteger(now) && now >= 0);
      input(Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= 20);
      clock = Math.max(clock, now);
      const expires = expiry(query, epoch, clock);
      sweep();
      const key = digest([query.must, query.prefer]);
      const binding = digest([key, query.limit, query.owner]);
      const session = sessions.get(query.requestId);
      const page = batch(query.limit, resolve);
      if (!session) return begin(query, collect, page, key, binding, expires);
      input(session.binding === binding);
      return resume(session, query.cursor, page);
    },
  };
}
