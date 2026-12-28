// Online, loopback-only observation. This program never starts a service, pushes
// a replica, queries internal sync state or stores any author material.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, signPost } from '../core/index.mjs';
import { checkPair, connectPair, createPairFinder } from '../assistant/pair/index.mjs';

const timeoutMs = 10_000;
const intervalMs = 25;
const stages = ['publish', 'edit', 'withdraw'];

function loopback(value) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/?$/.exec(value);
  if (!match || +match[1] < 1024 || +match[1] > 65535) throw new Error();
  return 'http://127.0.0.1:' + match[1];
}

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = fraction => {
    const ms = sorted[Math.ceil(fraction * sorted.length) - 1];
    return Number.isFinite(ms) ? Math.ceil(ms * 100) / 100 : null;
  };
  return {
    failed: sorted.filter(ms => !Number.isFinite(ms)).length,
    p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99),
    within1s: sorted.filter(ms => ms <= 1000).length,
    within3s: sorted.filter(ms => ms <= 3000).length,
    within10s: sorted.filter(ms => ms <= 10000).length,
  };
}

async function observe(start, ready) {
  try {
    for (let n = 0; n < timeoutMs / intervalMs && performance.now() - start < timeoutMs; n++) {
      const ok = await ready();
      const elapsed = performance.now() - start;
      if (elapsed > timeoutMs) break;
      if (ok) return elapsed;
      await wait(intervalMs);
    }
  } catch {
    // A transport failure or an invalid result is not evidence of a match or removal.
  }
  return Infinity;
}

async function measure(channels, finder, record, terms) {
  const { owner, id, version, action } = record.body;
  const withdrawing = action === 'withdraw';
  const start = performance.now();
  try {
    // The observer's local endpoint is B. The remote endpoint A is the sole writer.
    const receipt = await channels.remote.submit(record);
    if (!isDeepStrictEqual(receipt, {
      scope: 'local', owner, id, version, status: withdrawing ? 'withdrawn' : 'stored',
    })) throw new Error();
  } catch {
    return [Infinity, Infinity];
  }

  return Promise.all([
    observe(start, async () => {
      const result = await checkPair(channels, { owner, id });
      return result.confirmed && isDeepStrictEqual(result.record, record);
    }),
    observe(start, async () => {
      if (withdrawing) {
        // Inspect the index directly. A filtered or unavailable candidate is
        // not proof that B has removed its previously observed search hit.
        const page = await channels.local.search({ terms, limit: 1 });
        return page.scope === 'local' && page.cursor === null && page.records.length === 0;
      }
      const page = await finder.find({ terms, limit: 1 });
      if (page.status === 'unavailable') throw new Error();
      return page.status === 'found' && page.records.length === 1
        && isDeepStrictEqual(page.records[0], record);
    }),
  ]);
}

async function main(args) {
  const a = loopback(args[0]);
  const b = loopback(args[1]);
  const count = Number(args[2]);
  if (args.length !== 3 || a === b || String(count) !== args[2]
      || !Number.isInteger(count) || count < 1 || count > 1000) throw new Error();

  const channels = await connectPair(b, { allowPeer: async (peer, node) => peer === a && node === b });
  // Even the preflight sends terms only to B. Check reachability of both
  // endpoints with a fresh synthetic identifier, never with a shared query.
  const page = await channels.local.search({ terms: ['民宿'], limit: 1 });
  const absent = await checkPair(channels, { owner: createOwner().owner, id: randomUUID() });
  if (page.records.length || page.cursor !== null || absent.status !== 'missing') throw new Error();

  const samples = { publish: [], edit: [], withdraw: [] };
  const finder = createPairFinder(channels);
  let failed = false;
  rounds: for (let round = 0; round < count; round++) {
    const { owner, privateKey } = createOwner();
    const id = randomUUID();
    const key = { owner, id, pair: channels.local.pair };
    const base = {
      ...key, action: 'publish', keywords: [id], audience: 'public', expiresAt: null, contact: false,
    };
    const bodies = [
      { ...base, version: 1, text: '京都民宿' },
      { ...base, version: 2, text: '大阪民宿' },
      { ...key, action: 'withdraw', version: 3 },
    ];
    for (const [index, body] of bodies.entries()) {
      const record = signPost(body, privateKey);
      const terms = [index === 0 ? '京都' : '大阪', id];
      const result = await measure(channels, finder, record, terms);
      samples[stages[index]].push(result);
      if (result.includes(Infinity)) {
        failed = true;
        break rounds;
      }
    }
  }

  const report = { count, timeoutMs, intervalMs, unit: 'ms', failed };
  for (const stage of stages) {
    const rows = samples[stage];
    const metric = stage === 'withdraw' ? 'removed' : 'searchAndVerify';
    report[stage] = {
      attempted: rows.length, skipped: count - rows.length,
      confirmed: distribution(rows.map(row => row[0])),
      [metric]: distribution(rows.map(row => row[1])),
    };
  }
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  console.error('PAIR_MEASUREMENT_FAILED: check two fresh loopback directories and COUNT (1–1000).');
  process.exitCode = 1;
});
