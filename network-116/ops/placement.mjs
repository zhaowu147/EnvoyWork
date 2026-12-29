// Count verification keys at each original site. Index fan-out earns no credit.
import { isDeepStrictEqual } from 'node:util';

function requireCount(value, max, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('INVALID');
  return value;
}

function siteRoom(site) {
  const { capacity, load, reserve } = site ?? {};
  if (!isDeepStrictEqual(site, { capacity, load, reserve })) throw new Error('INVALID');
  return requireCount(capacity, 240) - requireCount(load, 1_000_000) - requireCount(reserve, 240);
}

function requireList(items, max, min = 1) {
  if (!Array.isArray(items)) throw new Error('INVALID');
  requireCount(items.length, max, min);
  const keys = Object.keys(items);
  if (keys.length !== items.length || keys.some((key, i) => key !== String(i))) throw new Error('INVALID');
}

function budgets(pairs) {
  requireList(pairs, 32);
  return pairs.map(sites => {
    requireList(sites, 2, 2);
    return [siteRoom(sites[0]), siteRoom(sites[1])];
  });
}

function summarize(demand, sites) {
  const limits = sites.map((values, pair) => {
    const remaining = Math.min(...values);
    return { pair, room: Math.max(0, remaining), pressure: Math.max(0, -remaining) };
  });
  const room = limits.reduce((sum, item) => sum + item.room, 0);
  return { demand, limits, room, shortfall: Math.max(0, demand - room) };
}

export function plan(input) {
  const { pagesPerSecond, recordsPerPage, pairs } = input;
  if (!isDeepStrictEqual(input, { pagesPerSecond, recordsPerPage, pairs })) throw new Error('INVALID');
  const demand = requireCount(pagesPerSecond, 1_000_000, 1) * requireCount(recordsPerPage, 20, 1);
  const report = summarize(demand, budgets(pairs));
  const { room, limits } = report;
  if (room < demand) return { status: 'defer', ...report, recommendation: [] };

  // Distribute whole keys by largest remainder without overbooking a site.
  const recommendation = limits.map(({ pair, room: free }) => ({
    pair, keysPerSecond: Math.floor(demand * free / room),
  }));
  const left = demand - recommendation.reduce((sum, item) => sum + item.keysPerSecond, 0);
  const priority = limits.toSorted((a, b) => (demand * b.room % room) - (demand * a.room % room));
  for (const { pair } of priority.slice(0, left)) recommendation[pair].keysPerSecond++;
  return { status: 'fit', ...report, recommendation: recommendation.filter(item => item.keysPerSecond) };
}

function choosePair(keys, limits, used, tightest = false) {
  let best;
  let score = Infinity;
  for (const { pair, room } of limits) {
    const projected = used[pair] + keys;
    if (projected > room) continue;
    const cost = tightest ? room - projected : projected / room;
    if (cost < score) {
      best = pair;
      score = cost;
    }
  }
  return best;
}

function remaining(item, sites, used) {
  return {
    remaining: item.room - used,
    siteRemaining: sites[item.pair].map(free => Math.max(0, free - used)),
  };
}

// Each attempt has private accounting. A failed pass returns no assignments.
function pack(ordered, limits, tightest) {
  const used = Array(limits.length).fill(0);
  const assignments = Array(ordered.length);
  for (const { index, keys } of ordered) {
    const best = choosePair(keys, limits, used, tightest);
    if (best === undefined) return null;
    used[best] += keys;
    assignments[index] = best;
  }
  return { assignments, used };
}

export function place(input) {
  const { units, pairs } = input;
  if (!isDeepStrictEqual(input, { units, pairs })) throw new Error('INVALID');
  requireList(units, 4096);
  const sites = budgets(pairs);
  const ordered = units.map((value, index) => ({ index, keys: requireCount(value, 1_000_000, 1) }));
  ordered.sort((a, b) => b.keys - a.keys || a.index - b.index);
  const demand = ordered.reduce((sum, unit) => sum + unit.keys, 0);
  const report = summarize(demand, sites);
  const { limits } = report;
  let placement;
  let reason;
  if (report.shortfall) reason = 'capacity';
  else if (limits.every(item => item.room < ordered[0].keys)) reason = 'unit';
  else {
    placement = pack(ordered, limits, false) ?? pack(ordered, limits, true);
    if (!placement) reason = 'unplaced';
  }

  const recommendation = [];
  for (const item of limits) {
    const keysPerSecond = placement?.used[item.pair] ?? 0;
    Object.assign(item, remaining(item, sites, keysPerSecond));
    if (keysPerSecond) recommendation.push({ pair: item.pair, keysPerSecond });
  }
  return {
    status: placement ? 'fit' : 'defer', ...report, ...(reason && { reason }),
    assignments: placement?.assignments ?? [], recommendation,
  };
}

// A new observation must cover all confirmed additions at both sites. Keep
// only numeric headroom, never the caller's mutable input or prior records.
function snapshot(input, previous) {
  const { revision, pairs, included } = input ?? {};
  const shape = previous ? { revision, pairs, included } : { revision, pairs };
  if (!isDeepStrictEqual(input, shape)) throw new Error('INVALID');
  requireCount(revision, Number.MAX_SAFE_INTEGER, 1);
  const sites = budgets(pairs);
  if (previous) {
    if (revision <= previous.revision) throw new Error('STALE');
    requireList(included, sites.length, sites.length);
    for (const count of included) requireCount(count, 240);
    if (!isDeepStrictEqual(included, previous.approved)) throw new Error('STALE');
    for (const [i, pair] of pairs.entries()) {
      if (pair.some(site => site.load < included[i])) throw new Error('INVALID');
    }
  }
  const { limits } = summarize(0, sites);
  return { revision, sites, limits, approved: Array(sites.length).fill(0) };
}

export function createPlanner(input) {
  let state = snapshot(input);
  let pending = null;

  function propose(keysPerSecond) {
    requireCount(keysPerSecond, 1_000_000, 1);
    const { revision, limits, approved } = state;
    const pair = choosePair(keysPerSecond, limits, approved);
    pending = null;
    if (pair === undefined) return { status: 'defer', revision, keysPerSecond };
    pending = Object.freeze({
      status: 'proposed', revision, pair, keysPerSecond,
      remaining: limits[pair].room - approved[pair] - keysPerSecond,
    });
    return pending;
  }

  function confirm(proposal, consent) {
    // Reference equality binds a single decision to this exact local suggestion.
    if (!pending || proposal !== pending) throw new Error('STALE');
    if (typeof consent !== 'boolean') throw new Error('INVALID');
    if (consent) state.approved[pending.pair] += pending.keysPerSecond;
    pending = null;
    return consent;
  }

  function status() {
    const { revision, sites, limits, approved } = state;
    return {
      revision,
      limits: limits.map(item => {
        const used = approved[item.pair];
        return { ...item, approved: used, ...remaining(item, sites, used) };
      }),
    };
  }

  function refresh(observation) {
    state = snapshot(observation, state);
    pending = null;
  }

  return Object.freeze({ propose, confirm, status, refresh });
}

if (import.meta.main) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16 * 1024) throw new Error('LIMIT');
      chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const input = JSON.parse(text);
    console.log(JSON.stringify(Object.hasOwn(input, 'units') ? place(input) : plan(input)));
  } catch {
    process.exitCode = 1;
    console.log(JSON.stringify({ error: 'INVALID_INPUT' }));
  }
}
