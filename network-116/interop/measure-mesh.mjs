// Four isolated services, two pull hops and one independently bootstrapped reader.
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isolatedRuntime } from '../test/runtime.mjs';
import { meshNetwork } from '../test/mesh-network.mjs';

const timeoutMs = 10_000;
const intervalMs = 50;
const roundMs = ms => Math.ceil(ms * 100) / 100;

// Failed observations sort last and become null at the affected quantiles.
export function distribution(times) {
  const sorted = times.toSorted((a, b) => a - b);
  function percentile(p) {
    const ms = sorted[Math.ceil(p * sorted.length) - 1];
    return Number.isFinite(ms) ? roundMs(ms) : null;
  }
  return {
    failed: sorted.filter(ms => !Number.isFinite(ms)).length,
    p50: percentile(.5), p95: percentile(.95), p99: percentile(.99),
    within1s: sorted.filter(ms => ms <= 1000).length,
    within3s: sorted.filter(ms => ms <= 3000).length,
    within10s: sorted.filter(ms => ms <= 10000).length,
  };
}

async function observe(start, probe) {
  try {
    while (performance.now() - start < timeoutMs) {
      const ready = await probe();
      const elapsed = performance.now() - start;
      if (ready && elapsed <= timeoutMs) return elapsed;
      if (elapsed >= timeoutMs) break;
      await wait(intervalMs);
    }
  } catch {
    // Never count an unavailable or malformed page as an empty index.
  }
  return Infinity;
}

async function measure(context, record, terms) {
  const { pair, reader, index, checkPair } = context;
  const { action, owner, id, version } = record.body;
  const removing = action === 'withdraw';
  const start = performance.now();
  try {
    const receipt = await pair.local.submit(record);
    const status = removing ? 'withdrawn' : 'stored';
    if (!isDeepStrictEqual(receipt, { scope: 'local', owner, id, version, status })) {
      return [Infinity, Infinity];
    }
  } catch {
    return [Infinity, Infinity];
  }
  return Promise.all([
    observe(start, async () => {
      const result = await checkPair(pair, { owner, id });
      return result.confirmed && isDeepStrictEqual(result.record, record);
    }),
    observe(start, async () => {
      if (removing) {
        const page = await index.meshSearch({ terms });
        return page.scope === 'local' && page.cursor === null && page.records.length === 0;
      }
      const page = await reader.lookup({ terms });
      if (page.status === 'unavailable' || page.status === 'capacity') throw new Error();
      return reader.node === index.node && page.status === 'found'
        && isDeepStrictEqual(page.records, [record]);
    }),
  ]);
}

async function experiment(t, count) {
  const kit = await isolatedRuntime(t, { assistant: true });
  const load = name => import(pathToFileURL(join(kit.client, name, 'index.mjs')));
  const { createOwner, signPost } = await load('core');
  const { checkPair, connectPair, connectMeshNode, joinNetwork } = await load('assistant');
  await using lab = await meshNetwork(t, kit);
  const { sites } = lab;
  const [a, b, , d] = sites;
  const allowed = new Set(lab.origins);
  const servicesMs = roundMs(lab.servicesMs);
  const start = performance.now();
  const reader = await joinNetwork(d.url, { allowNode: async origin => allowed.has(origin) });
  const joinMs = roundMs(performance.now() - start);
  if (reader.node !== d.url) throw new Error();
  const index = await connectMeshNode(d.url);
  const pair = await connectPair(a.url, { allowPeer: async peer => peer === b.url });
  const context = { reader, index, pair, checkPair };

  const publish = [];
  const withdraw = [];
  for (let n = 0; n < count; n++) {
    const { owner, privateKey } = createOwner();
    const key = { owner, id: randomUUID(), pair: pair.local.pair };
    const terms = ['合成' + randomUUID().slice(0, 8)];
    const post = signPost({
      ...key, action: 'publish', version: 1, audience: 'public', contact: false,
      expiresAt: null, text: terms[0], keywords: terms,
    }, privateKey);
    const published = await measure(context, post, terms);
    publish.push(published);
    // Without an observed hit, subsequent absence proves nothing.
    if (published.includes(Infinity)) break;
    const removal = signPost({ ...key, action: 'withdraw', version: 2 }, privateKey);
    const removed = await measure(context, removal, terms);
    withdraw.push(removed);
    if (removed.includes(Infinity)) break;
  }

  function summary(rows, metric) {
    return {
      attempted: rows.length, skipped: count - rows.length,
      confirmed: distribution(rows.map(row => row[0])),
      [metric]: distribution(rows.map(row => row[1])),
    };
  }
  // Wait for the last SQLite write and any transient journals to finish.
  await Promise.all(sites.map(site => site.stop()));
  const stateBytes = readdirSync(kit.state, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
  return {
    layer: 'loopback HTTP + assistant', count, timeoutMs, intervalMs, unit: 'ms',
    failed: [...publish, ...withdraw].some(row => row.includes(Infinity)),
    cold: { servicesMs, joinMs },
    resources: { services: sites.length, stateBytes, driverPeakRssKiB: process.resourceUsage().maxRSS },
    publish: summary(publish, 'searchAndVerify'), withdraw: summary(withdraw, 'removed'),
  };
}

async function run(count) {
  const cleanup = [];
  try {
    return await experiment({ after: fn => cleanup.push(fn) }, count);
  } finally {
    let failed = false;
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch { failed = true; }
    }
    if (failed) throw new Error();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !/^(?:[1-9]|10)$/.test(args[0])) {
    console.error('Usage: node interop/measure-mesh.mjs <1..10>');
    process.exitCode = 1;
  } else {
    try {
      const report = await run(Number(args[0]));
      console.log(JSON.stringify(report));
      if (report.failed) process.exitCode = 1;
    } catch {
      console.error('MESH_MEASUREMENT_FAILED');
      process.exitCode = 1;
    }
  }
}
