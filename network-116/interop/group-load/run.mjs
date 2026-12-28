// External, loopback-only driver. All product calls use the two staged roles.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { FILES, ASSISTANT_FILES } from '../../ops/files.mjs';
import { load } from '../offline/sites.mjs';
import { sampleResources } from '../load/services.mjs';
import { fleet } from './fleet.mjs';
import { probes, readers, seed } from './catalog.mjs';
import { runClock } from './clock.mjs';
import { measure, tracker, vetoCheck } from './pages.mjs';

export function options(args) {
  const names = ['server', 'assistant', 'rate', 'seconds'];
  const { values, tokens } = parseArgs({ args, tokens: true,
    options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
  });
  assert.equal(tokens.length, Object.keys(values).length);
  const { server, assistant, rate = '6', seconds = '6' } = values;
  assert.ok(server && assistant && ['6', '60'].includes(rate));
  assert.ok(/^[1-9]\d{0,2}$/.test(seconds) && Number(seconds) >= 3 && Number(seconds) <= 130);
  return { server, assistant, rate: Number(rate), seconds: Number(seconds) };
}

// Recheck the trusted, staged manifest as in interop/feed/sites.mjs. Take
// file names from this release's allowlist, never from command-line data.
function verify(directory, files) {
  let remaining = 16 * 1024 * 1024;
  function read(name, limit) {
    const file = join(directory, name);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && realpathSync(file) === file
      && stat.size > 0 && stat.size <= limit);
    remaining -= stat.size;
    assert.ok(remaining >= 0);
    return readFileSync(file);
  }
  const sums = files.toSorted().map(name =>
    hash('sha256', read(name, 1024 * 1024)) + '  ' + name + '\n').join('');
  assert.ok(read('SHA256SUMS', 65536).equals(Buffer.from(sums)));
  return files.length;
}

async function resources(sites, report, run) {
  const usage = report.resources = { samples: 0, missed: 0 };
  // W can disappear or return at a new PID. Keep CPU totals by child
  // instance, never by position in the current list of live processes.
  const cpu = new Map();
  async function sample() {
    const live = sites.sites();
    const result = { samples: 0, missed: 0 };
    await sampleResources(live, result);
    if (!result.samples) {
      usage.missed++;
      return;
    }
    usage.samples++;
    usage.peakSampledRssKiB = Math.max(usage.peakSampledRssKiB ?? 0, result.peakSampledRssKiB);
    for (const [i, site] of live.entries()) cpu.set(site.child, result.bySite[i].cpuMs);
    usage.serverCpuMs = [...cpu.values()].reduce((a, b) => a + b, 0);
  }
  await sample();
  let pending;
  const poll = setInterval(() => {
    pending ??= sample().finally(() => { pending = null; });
  }, 2000);
  const start = process.cpuUsage();
  const loop = performance.eventLoopUtilization();
  try {
    await run();
  } finally {
    clearInterval(poll);
    const { user, system } = process.cpuUsage(start);
    usage.driverCpuMs = Math.round((user + system) / 1000);
    usage.driverBusyPercent = Math.round(1000 * performance.eventLoopUtilization(loop).utilization) / 10;
    usage.driverPeakRssKiB = process.resourceUsage().maxRSS;
    await pending;
    await sample();
  }
}

async function drive(root, server, kit, report, signal) {
  await using stack = new AsyncDisposableStack();
  report.step = 'start';
  const sites = await fleet(stack, root, server, kit.core, signal);
  report.step = 'publish';
  const catalog = await seed(sites, kit, signal);
  report.step = 'index';
  await sites.startIndex();
  report.step = 'proofs';
  const check = await probes(sites, kit, catalog, signal);
  report.controls = {
    initial: catalog.blocks.reduce((n, block) => n + block.expected.length, 2),
    edited: 1, withdrawn: 1, witnessOnly: 1,
  };
  report.step = 'join';
  const { clients, control } = await readers(sites, kit.api);
  const query = tracker(stack, sites);
  report.controls.stable = await vetoCheck(query, control, catalog, check);
  report.controls.setupProbes = check.count();
  report.setupFeed = structuredClone(sites.background);

  async function transition(name, phase) {
    if (name === 'stable') return;
    const start = performance.now();
    const offline = name === 'outage';
    const before = check.count();
    if (offline) await sites.stopFirst();
    else await sites.restartFirst();
    phase.processMs = Math.round(performance.now() - start);
    if (report.continuous) {
      // Observe real scheduled pages without polling search under load.
      const field = offline ? 'firstFallbackMs' : 'firstProofMs';
      const deadline = start + (offline ? 18_000 : 38_000);
      while (phase[field] === undefined && performance.now() < deadline) {
        await delay(100, null, { signal });
      }
      phase.observedSwitchMs = phase[field] ?? null;
    } else {
      await check.waitSwitch(offline);
      phase.observedSwitchMs = Math.round(performance.now() - start);
    }
    report.controls[name] = await vetoCheck(query, control, catalog, check);
    phase.controlProbes = check.count() - before;
    phase.controlMs = Math.round(performance.now() - start);
  }

  const work = ({ block, term, client }) => {
    const sample = catalog.blocks[block];
    return measure(query, clients[client], sample, sample.terms[term], sites.index);
  };
  report.step = 'traffic';
  await resources(sites, report, () => runClock(report.config, report, {
    work, transition, background: sites.background, signal,
  }));
  report.step = 'final';
  await catalog.staleCopies();
  assert.ok(await check.vetoed());
  report.controls.totalProbes = check.count();
  assert.ok(sites.background.every(row => row.answered > 0 && !row.perItem));
  assert.ok(sites.sites().length === 7);
  report.step = 'shutdown';
}

export function verdict({ queries, phases, continuous }) {
  const { stable, outage, recovery } = phases;
  const proved = stable.hot.proofPages && stable.spread.proofPages
    && outage.fallbackPages && recovery.proofPages;
  const settled = continuous || (outage.fallbackPages === outage.planned
    && recovery.proofPages === recovery.planned);
  return proved && settled && queries.complete === queries.planned && !queries.otherMix
    && !stable.fallbackPages && queries.wire.searches === queries.started
    ? 'complete' : 'measuredWithLoss';
}

async function main(report, cancel) {
  assert.equal(process.versions.node.split('.')[0], '24');
  const args = options(process.argv.slice(2));
  const { rate, seconds } = report.config = { rate: args.rate, seconds: args.seconds };
  report.planned = rate * seconds;
  report.step = 'packages';
  const server = realpathSync(args.server);
  const assistant = realpathSync(args.assistant);
  assert.notEqual(server, assistant);
  report.packages = { server: verify(server, FILES), assistant: verify(assistant, ASSISTANT_FILES) };
  const kit = {
    api: await load(assistant, 'assistant/index.mjs'),
    core: await load(assistant, 'core/index.mjs'),
    transport: await load(assistant, 'transport/witness.mjs'),
    verifyProof: (await load(assistant, 'core/display.mjs')).verifyProof,
  };
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(seconds * 1000 + 120_000)]);
  process.umask(0o077);
  const area = mkdtempDisposableSync('/tmp/ew116-group-load-');
  try {
    await drive(realpathSync(area.path), server, kit, report, signal);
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
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const start = performance.now();
  try {
    await main(report, cancel);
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
