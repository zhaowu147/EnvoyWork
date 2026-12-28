// Open-loop dispatch adapted from interop/load/clock.mjs. Transition probes
// and control cases never spend a scheduled find or fill a missed slot.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { distribution } from '../load/clock.mjs';
import { traffic } from './pages.mjs';

const outcomes = ['complete', 'partial', 'capacity', 'timeout', 'failed', 'wrong'];
const phases = ['stable', 'outage', 'recovery'];
const maxActive = 8;
const maxLateMs = 250;
const timeoutMs = 3000;

export function schedule({ rate, seconds }) {
  const third = Math.floor(seconds / 3);
  return Array.from({ length: rate * seconds }, (_, id) => {
    const phase = phases[Math.min(2, Math.floor(id / (rate * third)))];
    const spread = Math.floor(id / 2);
    return {
      id, phase, at: id * 1000 / rate, kind: id % 2 ? 'spread' : 'hot',
      block: id % 2 ? 1 + spread % 16 : 0,
      term: id % 2 ? Math.floor(spread / 16) % 8 : 0,
      client: id % 8,
    };
  });
}

function tally() {
  return {
    planned: 0, started: 0, notStarted: 0, missed: { late: 0, busy: 0, cancelled: 0 },
    ...Object.fromEntries(outcomes.map(name => [name, 0])),
    failure: { unavailable: 0, unsupported: 0, thrown: 0 },
    partialLimited: 0, proofPages: 0, fallbackPages: 0, otherMix: 0,
    wire: traffic(), queueMs: [], elapsedMs: [], totalMs: [],
  };
}

function add(row, event) {
  const { row: wire, status, limited, queue, elapsed } = event;
  row.started++;
  row[status]++;
  if (status === 'failed') row.failure[event.failure]++;
  if (status === 'partial' && limited) row.partialLimited++;
  row.queueMs.push(queue);
  row.elapsedMs.push(elapsed);
  row.totalMs.push(queue + elapsed);
  for (const name of Object.keys(wire)) {
    if (name !== 'groups') row.wire[name] += wire[name];
  }
  for (const [i, group] of wire.groups.entries()) {
    for (const name of Object.keys(group)) row.wire.groups[i][name] += group[name];
  }
  if (status === 'complete') {
    const [affected, healthy] = wire.groups;
    if (affected.proved === 2 && healthy.proved === 3) row.proofPages++;
    else if (affected.live === 2 && healthy.proved === 3) row.fallbackPages++;
    else row.otherMix++;
  }
}

function finish(row) {
  row.notStarted = row.planned - row.started;
  row.missed.cancelled = row.notStarted - row.missed.busy - row.missed.late;
  assert.ok(row.missed.cancelled >= 0);
  assert.equal(row.started, outcomes.reduce((sum, name) => sum + row[name], 0));
  assert.equal(row.failed, Object.values(row.failure).reduce((sum, n) => sum + n, 0));
  assert.equal(row.complete, row.proofPages + row.fallbackPages + row.otherMix);
  for (const name of ['queueMs', 'elapsedMs', 'totalMs']) row[name] = distribution(row[name]);
}

function snapshot(groups) {
  return groups.map(row => ({ ...row }));
}

function delta(groups, baseline) {
  return groups.map((row, i) => Object.fromEntries(
    Object.keys(row).map(name => [name, row[name] - baseline[i][name]])));
}

export async function runClock(config, report, { work, transition, background, signal }) {
  const slots = schedule(config);
  const total = report.queries = tally();
  const byPhase = report.phases = Object.fromEntries(phases.map(phase => [phase, {
    ...tally(), hot: tally(), spread: tally(),
  }]));
  const rows = slot => [total, byPhase[slot.phase], byPhase[slot.phase][slot.kind]];
  for (const slot of slots) for (const row of rows(slot)) row.planned++;
  const continuous = report.continuous = config.seconds >= 120;
  const active = new Set();
  const switches = [];
  let failed = false;
  let baseline;
  let current;
  let phaseStart;
  let cpu;
  report.peakActive = 0;

  async function wait(until) {
    while (!signal.aborted && !failed && performance.now() < until) {
      await delay(Math.max(1, until - performance.now()), undefined, { signal });
    }
  }

  async function page(slot, queue, start) {
    let event;
    try {
      event = await work(slot);
    } catch {
      failed = true;
      event = { status: 'wrong', row: traffic() };
    }
    const elapsed = performance.now() - start;
    if (event.row.searches > 1 || event.row.witness || event.row.unexpected) event.status = 'wrong';
    if (event.status !== 'wrong' && elapsed >= timeoutMs) event.status = 'timeout';
    const phase = byPhase[slot.phase];
    if (event.status === 'complete') {
      const [affected, healthy] = event.row.groups;
      const offset = Math.round(elapsed + slot.at + queue - phase.at);
      if (affected.live === 2 && healthy.proved === 3) phase.firstFallbackMs ??= offset;
      if (affected.proved + healthy.proved === 5) phase.firstProofMs ??= offset;
    }
    for (const row of rows(slot)) add(row, { ...event, queue, elapsed });
    if (event.status === 'wrong') failed = true;
  }

  function closePhase() {
    if (!current) return;
    current.background = delta(background, baseline);
    const { user, system } = process.cpuUsage(cpu);
    current.driverCpuMs = Math.round((user + system) / 1000);
    current.wallMs = Math.round(performance.now() - phaseStart);
    current = null;
  }

  const clock = performance.now();
  let base = clock;
  try {
    for (const slot of slots) {
      await wait(base + slot.at);
      if (failed || signal.aborted) break;
      if (current !== byPhase[slot.phase]) {
        if (!continuous && current) await Promise.all(active);
        closePhase();
        const phase = current = byPhase[slot.phase];
        phase.at = slot.at;
        baseline = snapshot(background);
        phaseStart = performance.now();
        cpu = process.cpuUsage();
        const change = transition(slot.phase, phase).catch(() => {
          phase.transitionFailed = true;
          failed = true;
        });
        switches.push(change);
        if (!continuous) {
          await change;
          // The short drill deliberately separates settling from offered load.
          base = performance.now() - slot.at;
        }
      }
      if (failed || signal.aborted) break;
      const now = performance.now();
      const queue = now - (base + slot.at);
      const missed = queue > maxLateMs || now >= base + config.seconds * 1000 ? 'late'
        : active.size >= maxActive ? 'busy' : null;
      if (missed) {
        for (const row of rows(slot)) row.missed[missed]++;
        continue;
      }
      const task = page(slot, queue, now).finally(() => active.delete(task));
      active.add(task);
      report.peakActive = Math.max(report.peakActive, active.size);
    }
    await wait(base + config.seconds * 1000);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await Promise.all([...active, ...switches]);
    closePhase();
    report.wallMs = Math.round(performance.now() - clock);
    finish(total);
    for (const phase of Object.values(byPhase)) {
      for (const row of [phase, phase.hot, phase.spread]) finish(row);
    }
  }
  signal.throwIfAborted();
  assert.ok(!failed && !total.wrong && !total.missed.cancelled);
}
