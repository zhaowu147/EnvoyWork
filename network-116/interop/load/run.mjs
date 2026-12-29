import assert from 'node:assert/strict';
import { existsSync, mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runClock } from './clock.mjs';
import { runtime } from './catalog.mjs';
import { isolateCpu } from './isolation.mjs';
import { prepareClients, readersPerGroup } from './readers.mjs';
import { diskBytes, sampleResources, startServices } from './services.mjs';

const report = { status: 'driverFailed', stage: 'options', cleaned: false };
const controller = new AbortController();
const cancel = () => controller.abort();

// No other scenario in this drive uses readBatch. A successful five-person
// query must have one successful index search and both real batch responses.
function checkTraffic({ sites, byGroup, byIndex, config }) {
  for (const [i, { complete }] of byGroup.entries()) {
    const [entry, peer] = sites.slice(i * 2, i * 2 + 2);
    assert.ok(entry.meshSearch.ok - entry.setupSearches >= byIndex[i].complete);
    assert.ok(entry.meshSearch.requests - entry.setupSearches <= byIndex[i].started);
    assert.equal(peer.meshSearch?.requests ?? 0, 0);
    for (const site of [entry, peer]) {
      assert.ok((site.readBatch?.ok ?? 0) >= complete);
      assert.ok((site.readBatch?.requests ?? 0) <= byGroup[i].started);
      if (site.readKeys !== undefined) assert.ok(site.readKeys + (site.mergedKeys ?? 0) >= complete * 5);
      if (config.g3) {
        assert.ok(site.mergedKeys !== undefined && site.storageWindows > 0);
        assert.equal(site.storage.directory?.sessionLimit, 8192);
        assert.equal(site.storage.mesh?.sessionLimit, 8192);
        assert.equal(site.storage.mail?.heldLimit, 4096);
      }
    }
  }
}

function options() {
  assert.equal(process.versions.node.split('.')[0], '24');
  const { values, tokens } = parseArgs({ tokens: true, options: {
    rate: { type: 'string', default: '6' }, seconds: { type: 'string', default: '10' },
    groups: { type: 'string', default: '1' },
    'single-read-reserve': { type: 'string' },
    'index-share': { type: 'string' }, 'origin-share': { type: 'string' },
    posts: { type: 'string', default: '10' }, keys: { type: 'string', default: 'hot' },
    g2: { type: 'boolean' }, g3: { type: 'boolean' }, 'isolate-cpu': { type: 'boolean' },
  } });
  assert.equal(new Set(tokens.map(t => t.name)).size, tokens.length);
  assert.ok(!values.g2 || !values.g3);
  const input = {};
  for (const [key, max] of Object.entries({ rate: 60, seconds: 150, groups: 3 })) {
    assert.ok(/^[1-9][0-9]{0,2}$/.test(values[key]) && Number(values[key]) <= max);
    input[key] = Number(values[key]);
  }
  const reserve = values['single-read-reserve'];
  if (reserve !== undefined) {
    assert.ok(/^(?:[1-9]|1[0-9]|2[0-4])$/.test(reserve));
    input.singleReadReserve = Number(reserve);
  }
  if (values['index-share'] !== undefined || values['origin-share'] !== undefined) {
    assert.equal(input.groups, 2);
    for (const axis of ['index', 'origin']) {
      const share = values[axis + '-share'] ?? '50';
      assert.ok(['50', '90', '100'].includes(share));
      input[axis + 'Share'] = Number(share);
    }
  }
  assert.ok(/^[1-9][0-9]{0,3}0$/.test(values.posts) && Number(values.posts) <= 10000);
  input.posts = Number(values.posts);
  assert.ok(values.keys === 'hot' || (values.keys === 'distinct' && input.posts >= 100));
  input.keys = values.keys;
  if (values.g2) input.g2 = true;
  if (values.g3) input.g3 = true;
  if (values['isolate-cpu']) {
    assert.ok(input.g3);
    input.isolateCpu = true;
  }
  return input;
}

async function drive(root, config) {
  await using stack = new AsyncDisposableStack();
  const setup = performance.now();
  report.stage = 'isolation';
  const isolation = config.isolateCpu ? isolateCpu(report) : undefined;
  report.stage = 'runtime';
  const kit = await runtime(root, config);
  report.stage = 'startup';
  const { sites, catalogs } = await startServices(root, config, stack, controller, kit, isolation?.spawnService);
  report.sites = sites.map(site => site.metrics);
  report.stage = 'prepare';
  const clients = await prepareClients(root, sites, catalogs, stack, kit.api, config, controller.signal);
  report.setupMs = Math.round(performance.now() - setup);
  report.diskBytes = { before: diskBytes(root, sites.length) };
  report.readersPerGroup = readersPerGroup;
  const usage = report.servers = { samples: 0, missed: 0 };
  await sampleResources(sites, usage);
  isolation?.sample(sites);
  let sample;
  const interval = setInterval(() => {
    sample ??= sampleResources(sites, usage).finally(() => { sample = null; });
  }, 2000);
  const cpu = process.cpuUsage();
  const busy = performance.eventLoopUtilization();
  report.stage = 'traffic';
  try {
    await runClock(config, clients, report, controller.signal);
  } finally {
    clearInterval(interval);
    const { user, system } = process.cpuUsage(cpu);
    report.driver = {
      cpuMs: Math.round((user + system) / 1000),
      busyPercent: Math.round(performance.eventLoopUtilization(busy).utilization * 1000) / 10,
      peakRssKiB: process.resourceUsage().maxRSS,
    };
    isolation?.sample(sites);
    await sample;
    await sampleResources(sites, usage);
    report.diskBytes.after = diskBytes(root, sites.length);
  }
  report.stage = 'shutdown';
}

async function main() {
  const config = report.config = options();
  process.umask(0o077);
  const space = mkdtempDisposableSync(join(tmpdir(), 'ew116-load-'));
  const timer = setTimeout(cancel, config.seconds * 1000 + (config.posts > 10 ? 480_000 : 90_000));
  try {
    const root = realpathSync(space.path);
    await drive(root, config);
    report.diskBytes.closed = diskBytes(root, report.sites.length);
    controller.signal.throwIfAborted();
    report.stage = 'counters';
    checkTraffic(report);
    const q = report.queries;
    assert.ok(!report.driverErrors);
    report.stage = 'finished';
    report.status = q.complete === q.planned
      && Object.values(report.activity).every(row => row.complete === row.planned)
      ? 'complete' : 'measuredWithLoss';
  } finally {
    clearTimeout(timer);
    space.remove();
    report.cleaned = !existsSync(space.path);
  }
}

process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  await main();
} catch {
  report.status = controller.signal.aborted ? 'interrupted' : 'driverFailed';
  process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
console.log(JSON.stringify(report));
