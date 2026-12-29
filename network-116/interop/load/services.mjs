// Adapt the drill/fleet.mjs temporary origin reservation for independent pairs.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { prepareCatalog } from './catalog.mjs';

const execute = promisify(execFile);

async function reserve(count, sockets) {
  const origins = [];
  for (let i = 0; i < count; i++) {
    const socket = sockets.use(createServer(client => client.destroy()));
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    origins.push('http://127.0.0.1:' + socket.address().port);
  }
  return origins;
}

const operations = ['readBatch', 'meshSearch', 'read', 'submit', 'mail'];
const counters = ['requests', 'ok', 'rejected', 'capacity', 'unavailable', 'durationUs', 'maxUs'];
const reasons = new Set([
  'entry', 'inFlight', 'search', 'read', 'meshSearch', 'publish', 'withdraw', 'mailRate',
  'mailInFlight', 'changes', 'meshChanges', 'response', 'backend', 'other',
]);

function add(target, row) {
  assert.ok(row.requests === row.ok + row.rejected + row.unavailable);
  for (const name of counters) {
    assert.ok(Number.isSafeInteger(row[name]) && row[name] >= 0);
    const previous = target[name] ?? 0;
    target[name] = name === 'maxUs' ? Math.max(previous, row[name]) : previous + row[name];
  }
}

// Storage is a snapshot, not another interval of request counters.
function storageSnapshot(row) {
  const snapshot = {};
  for (const role of ['directory', 'mesh', 'mail']) {
    const source = row[role];
    if (!source) continue;
    const store = snapshot[role] = {};
    if (source.unavailable === true) store.unavailable = true;
    if (['ok', 'warning', 'paused'].includes(source.level)) store.level = source.level;
    for (const field of ['active', 'activeLimit', 'retained', 'retainedLimit', 'pageCount',
      'usedPages', 'freePages', 'pageSize', 'maxPages', 'cleanupFailures', 'sessionLimit',
      'sessions', 'pools', 'pages', 'references', 'held', 'pending', 'heldLimit', 'bytes',
      'boxes', 'controls', 'fileBytes', 'reusableBytes', 'usedPageBytes']) {
      if (!Object.hasOwn(source, field)) continue;
      assert.ok(Number.isSafeInteger(source[field]) && source[field] >= 0);
      store[field] = source[field];
    }
  }
  return snapshot;
}

// Only selected counts and fixed statuses may reach the report, never raw stderr.
export function aggregate(metrics, line) {
  const row = JSON.parse(line);
  if (row.event === 'storage_metrics') {
    metrics.storageWindows = (metrics.storageWindows ?? 0) + 1;
    metrics.storage = storageSnapshot(row);
    return;
  }
  assert.equal(row.event, 'gateway_metrics');
  if (Object.hasOwn(row, 'mergedKeys')) {
    assert.ok(Number.isSafeInteger(row.mergedKeys) && row.mergedKeys >= 0);
    metrics.mergedKeys = (metrics.mergedKeys ?? 0) + row.mergedKeys;
  }
  if (Object.hasOwn(row, 'readKeys') || Object.hasOwn(row, 'peakInFlight') || Object.hasOwn(row, 'capacityByReason')) {
    assert.ok(Number.isSafeInteger(row.readKeys) && row.readKeys >= 0);
    assert.ok(Number.isSafeInteger(row.peakInFlight) && row.peakInFlight >= 0 && row.peakInFlight <= 64);
    metrics.readKeys = (metrics.readKeys ?? 0) + row.readKeys;
    metrics.peakInFlight = Math.max(metrics.peakInFlight ?? 0, row.peakInFlight);
    const totals = metrics.capacityByReason ??= {};
    let count = 0;
    for (const [reason, amount] of Object.entries(row.capacityByReason)) {
      assert.ok(reasons.has(reason) && Number.isSafeInteger(amount) && amount > 0);
      totals[reason] = (totals[reason] ?? 0) + amount;
      count += amount;
    }
    assert.equal(count, row.capacity);
  }
  add(metrics.total, row);
  for (const op of operations) {
    if (Object.hasOwn(row.operations, op)) add(metrics[op] ??= {}, row.operations[op]);
  }
  metrics.windows++;
}

function launch(root, i, origins, abort, config, checkout, spawnService) {
  const folder = join(root, 'node-' + i);
  const { singleReadReserve, g3, indexShare } = config;
  const origin = origins[i];
  const child = spawnService([
    '--permission', '--allow-fs-read=' + checkout, '--allow-fs-read=' + folder,
    '--allow-fs-write=' + folder, join(checkout, 'server.mjs'),
    '--db', 'directory.sqlite', '--mesh', 'index.sqlite', '--mail', 'mail.sqlite',
    '--port', new URL(origin).port, '--origin', origin, '--peer', origins[i ^ 1],
    '--batch-read', 'on', '--metrics', 'aggregate',
    ...(indexShare && i % 2 === 0 ? ['--neighbor', origins[i ^ 2]] : []),
    ...(g3 ? ['--merge-reads', 'on', '--session-limit', '8192',
      '--store-guard', 'on', '--mail-held-limit', '4096'] : []),
    ...(singleReadReserve === undefined ? [] : ['--single-read-reserve', String(singleReadReserve)]),
  ], { cwd: folder, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  const metrics = { windows: 0, total: {} };
  let started = false;
  let stopping;
  let stderr = '';
  let invalid = false;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (invalid) return;
    const lines = (stderr + chunk).split('\n');
    stderr = lines.pop();
    try {
      assert.ok(stderr.length <= 65536);
      for (const line of lines) aggregate(metrics, line);
    } catch {
      invalid = true;
    }
  });
  const fail = () => ready.reject(new Error('STARTUP'));
  child.on('error', fail);
  const closed = new Promise(resolve => child.on('close', code => {
    if (!started) fail();
    if (!stopping) abort.abort();
    resolve(code);
  }));
  child.stdout.once('data', chunk => {
    if (chunk.toString() !== origin + '\n') return fail();
    started = true;
    ready.resolve();
  });
  const timer = setTimeout(fail, 8000);
  const startup = ready.promise.finally(() => clearTimeout(timer));
  async function stop() {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      const code = await closed;
      assert.ok(code === 0 && !invalid && !stderr && metrics.windows > 0);
    } finally {
      clearTimeout(force);
    }
  }
  return { origin, child, startup, metrics, close: () => stopping ??= stop() };
}

const spawnNode = (args, options) => spawn(process.execPath, args, options);

export async function startServices(root, config, stack, abort, kit, spawnService = spawnNode) {
  let origins;
  const catalogs = [];
  {
    // Keep every origin reserved until all signed pair IDs are on disk.
    await using sockets = new AsyncDisposableStack();
    origins = await reserve(config.groups * 2, sockets);
    for (const i of origins.keys()) {
      const folder = join(root, 'node-' + i);
      mkdirSync(folder, { mode: 0o700 });
      if (i % 2 === 0) {
        const pair = kit.core.pairId(origins[i], origins[i + 1]);
        catalogs.push(await prepareCatalog(kit, folder, pair, config, abort.signal));
      }
    }
  }
  const sites = [];
  stack.defer(async () => {
    const stopped = await Promise.allSettled(sites.map(site => site.close()));
    assert.ok(stopped.every(item => item.status === 'fulfilled'));
  });
  for (const i of origins.keys()) {
    abort.signal.throwIfAborted();
    sites.push(launch(root, i, origins, abort, config, kit.server, spawnService));
    await sites[i].startup;
  }
  return { sites, catalogs };
}

// Count only the private service folders, not client stores or release files.
export function diskBytes(root, count) {
  return Array.from({ length: count }, (_, i) => {
    const folder = join(root, 'node-' + i);
    let total = 0;
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      // An SQLite journal may already have disappeared since readdir.
      if (file.isFile()) total += statSync(join(folder, file.name), { throwIfNoEntry: false })?.size ?? 0;
    }
    return total;
  });
}

// Observe only these child PIDs. Do not inspect arguments, environments or
// unrelated processes. ps can be unavailable; that is not a zero sample.
export async function sampleResources(sites, usage) {
  try {
    const pids = sites.map(({ child }) => child.pid);
    const { stdout } = await execute('/bin/ps', [
      '-p', pids.join(','), '-o', 'pid=,rss=,time=',
    ], { env: {}, timeout: 1500, maxBuffer: 4096 });
    let rss = 0;
    let cpu = 0;
    const rows = stdout.trim().split('\n');
    assert.equal(rows.length, sites.length);
    const bySite = [];
    for (const row of rows) {
      const [pid, memory, time] = row.trim().split(/\s+/);
      const seconds = time.split(':').reduce((s, n) => s * 60 + Number(n), 0);
      const i = pids.indexOf(Number(pid));
      assert.ok(i >= 0 && !bySite[i] && Number(memory) > 0 && Number.isFinite(seconds));
      bySite[i] = {
        cpuMs: Math.round(seconds * 1000),
        peakSampledRssKiB: Math.max(usage.bySite?.[i].peakSampledRssKiB ?? 0, Number(memory)),
      };
      rss += Number(memory);
      cpu += seconds * 1000;
    }
    usage.bySite = bySite;
    usage.cpuMs = Math.round(cpu);
    usage.peakSampledRssKiB = Math.max(usage.peakSampledRssKiB ?? 0, rss);
    usage.samples++;
  } catch {
    usage.missed++;
  }
}
