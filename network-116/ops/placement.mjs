// Count verification keys at each original site. Index fan-out earns no credit.
import { isDeepStrictEqual } from 'node:util';

function requireCount(value, max, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('INVALID');
  return value;
}

function siteRoom(site) {
  const { capacity, load, reserve } = site;
  if (!isDeepStrictEqual(site, { capacity, load, reserve })) throw new Error('INVALID');
  return requireCount(capacity, 240) - requireCount(load, 1_000_000) - requireCount(reserve, 240);
}

export function plan(input) {
  const { pagesPerSecond, recordsPerPage, pairs } = input;
  if (!isDeepStrictEqual(input, { pagesPerSecond, recordsPerPage, pairs })
      || !Array.isArray(pairs)) throw new Error('INVALID');
  requireCount(pairs.length, 32, 1);
  const demand = requireCount(pagesPerSecond, 1_000_000, 1) * requireCount(recordsPerPage, 20, 1);
  const limits = pairs.map((sites, pair) => {
    if (!Array.isArray(sites) || sites.length !== 2) throw new Error('INVALID');
    const remaining = Math.min(...sites.map(siteRoom));
    return { pair, room: Math.max(0, remaining), pressure: Math.max(0, -remaining) };
  });
  const room = limits.reduce((sum, item) => sum + item.room, 0);
  const report = { demand, limits, room, shortfall: Math.max(0, demand - room) };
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

if (import.meta.main) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16 * 1024) throw new Error('LIMIT');
      chunks.push(chunk);
    }
    const input = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    console.log(JSON.stringify(plan(JSON.parse(input))));
  } catch {
    process.exitCode = 1;
    console.log(JSON.stringify({ error: 'INVALID_INPUT' }));
  }
}
