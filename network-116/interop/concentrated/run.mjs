// Both staged releases use the same driver, permission boundaries and clock.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, lstatSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { load } from '../offline/sites.mjs';
import { sampleResources } from '../load/services.mjs';
import { readers } from '../group-load/catalog.mjs';
import { options } from '../group-load/run.mjs';
import { catalog } from './catalog.mjs';
import { drive } from './clock.mjs';
import { fleet } from './fleet.mjs';
import { preparePages } from './pages.mjs';

// As in interop/feed/sites.mjs, recheck a previously trusted release at
// point of use. G8 has its own manifest, independent of the live checkout.
function verify(root, required) {
  let remaining = 16 * 1024 * 1024;
  function read(name, limit) {
    const file = join(root, name);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && file === realpathSync(file)
      && stat.size > 0 && stat.size <= limit);
    remaining -= stat.size;
    assert.ok(remaining >= 0);
    return readFileSync(file);
  }
  const sums = read('SHA256SUMS', 65536);
  const names = new Set();
  for (const line of sums.toString().trimEnd().split('\n')) {
    const [, digest, name] = /^([a-f0-9]{64})  (\w[\w.-]*(?:\/\w[\w.-]*)*)$/.exec(line);
    assert.ok(!names.has(name) && hash('sha256', read(name, 1024 * 1024)) === digest);
    names.add(name);
  }
  assert.ok(required.every(name => names.has(name)));
  return { files: names.size, manifest: hash('sha256', sums) };
}

function stations(sites, report, stack) {
  const rows = report.stations = sites.groups.map(() => {
    const station = () => ({ reads: 0, limited: 0, writes: 0 });
    return { a: station(), b: station() };
  });
  const peers = new Map();
  sites.groups.forEach((group, i) => {
    for (const key of ['a', 'b']) peers.set(group[key], rows[i][key]);
  });
  function receive({ request, response }) {
    const row = peers.get('http://' + request.getHeader('host'));
    if (!row) return;
    if (request.path === '/v1/submit') row.writes++;
    if (request.path === '/v1/read') {
      row.reads++;
      if (response.statusCode === 429) row.limited++;
    }
  }
  subscribe('http.client.response.finish', receive);
  stack.defer(() => unsubscribe('http.client.response.finish', receive));
}

async function traffic(report, sites, samples, calls, signal) {
  const usage = report.resources = { samples: 0, missed: 0 };
  const sample = () => sampleResources(sites.sites(), usage);
  await sample();
  let pending;
  const timer = setInterval(() => {
    pending ??= sample().finally(() => { pending = null; });
  }, 2000);
  const baseline = process.cpuUsage();
  const loop = performance.eventLoopUtilization();
  try {
    await drive(report, sites, samples, calls, signal);
  } finally {
    clearInterval(timer);
    const { user, system } = process.cpuUsage(baseline);
    usage.driverCpuMs = Math.round((user + system) / 1000);
    usage.driverBusyPercent = Math.round(performance.eventLoopUtilization(loop).utilization * 1000) / 10;
    usage.driverPeakRssKiB = process.resourceUsage().maxRSS;
    await pending;
    await sample();
    delete usage.bySite;
  }
}

async function exercise(root, server, assistant, report, signal) {
  await using stack = new AsyncDisposableStack();
  const kit = {
    api: await load(assistant, 'assistant/index.mjs'),
    core: await load(assistant, 'core/index.mjs'),
    transport: await load(assistant, 'transport/witness.mjs'),
    verifyProof: (await load(assistant, 'core/display.mjs')).verifyProof,
  };
  report.step = 'services';
  const sites = await fleet(stack, root, server, kit.core, signal);
  report.step = 'seed';
  const controls = report.controls = { published: 0, probes: 0 };
  const samples = await catalog(sites, kit, controls, signal);
  report.step = 'readers';
  const clients = await readers(sites, kit.api);
  const calls = preparePages(stack, sites, samples, clients);
  report.setup = structuredClone({ background: sites.background, protection: sites.protectedWrites });
  report.step = 'traffic';
  {
    using window = new DisposableStack();
    stations(sites, report, window);
    await traffic(report, sites, samples, calls, signal);
  }
  report.step = 'recheck';
  await samples.finish();
  assert.ok(sites.background.every(row => !row.perItem) && sites.sites().length === 7);
  report.step = 'shutdown';
}

export function verdict(report) {
  const { queries, mixed, phases: { stable, outage, recovery } } = report;
  const proved = stable.hot.provedPages && stable.spread.provedPages && recovery.provedPages;
  const complete = queries.planned === queries.complete && mixed.planned === mixed.partial
    && mixed.retained[4] === mixed.planned && mixed.wire.groups[1].proved === 3 * mixed.planned
    && !stable.wire.groups[0].a && !stable.wire.groups[0].b
    && queries.wire.searches === queries.started && outage.wire.groups[0].live > 0;
  return proved && complete ? 'complete' : 'measuredWithLoss';
}

async function run(report, cancel) {
  assert.equal(process.versions.node.split('.')[0], '24');
  const args = options(process.argv.slice(2));
  const { rate, seconds } = report.config = { rate: args.rate, seconds: args.seconds };
  report.planned = rate * seconds;
  report.step = 'packages';
  const server = realpathSync(args.server);
  const assistant = realpathSync(args.assistant);
  assert.notEqual(server, assistant);
  report.packages = {
    server: verify(server, ['server.mjs', 'witness/server.mjs', 'sync/display.mjs', 'transport/feed.mjs']),
    assistant: verify(assistant, ['assistant/index.mjs', 'core/index.mjs', 'core/display.mjs', 'transport/witness.mjs']),
  };
  process.umask(0o077);
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(seconds * 1000 + 120_000)]);
  const area = mkdtempDisposableSync('/tmp/ew116-concentrated-');
  try {
    await exercise(realpathSync(area.path), server, assistant, report, signal);
    signal.throwIfAborted();
  } finally {
    area.remove();
    report.cleaned = !existsSync(area.path);
  }
  report.step = 'finished';
  report.status = verdict(report);
}

if (import.meta.main) {
  const report = { step: 'options' };
  const start = performance.now();
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await run(report, cancel);
  } catch {
    report.status = cancel.signal.aborted ? 'interrupted' : 'failed';
    process.exitCode = 1;
  }
  if (report.planned && !report.queries) {
    report.queries = { planned: report.planned, started: 0, notStarted: report.planned };
  }
  report.elapsedMs = Math.round(performance.now() - start);
  console.log(JSON.stringify(report));
}
