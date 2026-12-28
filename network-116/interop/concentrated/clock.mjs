// Reuse the G8 nominal schedule, with independent mixed controls and a
// separate protected write. No operation is sent to cover a missed slot.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { schedule } from '../group-load/clock.mjs';
import { traffic } from '../group-load/pages.mjs';
import { distribution } from '../load/clock.mjs';
import { errors } from './pages.mjs';

const phases = ['stable', 'outage', 'recovery'];
const outcomes = ['complete', 'partial', 'capacity', 'unavailable', 'unsupported', 'failed', 'timeout', 'wrong'];
const counters = fields => Object.fromEntries(fields.map(field => [field, 0]));
const ms = elapsed => Math.round(elapsed * 100) / 100;

export function plan(config) {
  const slots = schedule(config);
  const third = Math.floor(config.seconds / 3);
  for (let second = 0; second < config.seconds; second++) {
    const phase = phases[Math.min(2, Math.floor(second / third))];
    slots.push({ phase, at: second * 1000 + 420, mixed: true, term: 0 });
  }
  // In the long run this is about 30 seconds into the isolated period.
  const at = 1000 * third + Math.floor(700 * third);
  slots.push({ phase: 'outage', at, change: true });
  return slots.sort((a, b) => a.at - b.at);
}

function tally() {
  return {
    planned: 0, started: 0, finished: 0, notStarted: 0, missed: { busy: 0, late: 0, cancelled: 0 },
    ...counters(outcomes), partialLimited: 0, provedPages: 0, retained: Array(6).fill(0),
    wire: traffic(), queueMs: [], elapsedMs: [], totalMs: [],
  };
}

function finish(row) {
  row.notStarted = row.planned - row.started;
  row.missed.cancelled = row.notStarted - row.missed.late - row.missed.busy;
  assert.ok(row.missed.cancelled >= 0);
  assert.equal(row.started, row.finished);
  assert.equal(row.finished, outcomes.reduce((sum, k) => sum + row[k], 0));
  assert.equal(row.finished, row.retained.reduce((sum, n) => sum + n, 0));
  for (const key of ['queueMs', 'elapsedMs', 'totalMs']) row[key] = distribution(row[key]);
}

function addCounts(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number') target[key] += value;
  }
}

function record(row, event, queued, elapsed) {
  const { row: wire, status, kept, limited } = event;
  row.finished++;
  row[status]++;
  if (status === 'partial' && limited) row.partialLimited++;
  if (status === 'complete' && wire.groups[0].proved === 5) row.provedPages++;
  row.retained[status === 'wrong' ? 0 : kept]++;
  addCounts(row.wire, wire);
  wire.groups.forEach((group, i) => addCounts(row.wire.groups[i], group));
  row.queueMs.push(queued);
  row.elapsedMs.push(elapsed);
  row.totalMs.push(queued + elapsed);
}

function diff(current, before) {
  return current.map((row, i) => Object.fromEntries(
    Object.keys(row).map(key => [key, row[key] - before[i][key]])));
}

export async function drive(report, sites, samples, calls, signal) {
  const { config } = report;
  const slots = plan(config);
  const continuous = report.continuous = config.seconds >= 120;
  const queries = report.queries = tally();
  const mixed = report.mixed = tally();
  const issues = report.errors = counters(errors);
  const stages = report.phases = Object.fromEntries(phases.map(name => [name, {
    ...tally(), hot: tally(), spread: tally(), mixed: tally(),
  }]));
  function rows(slot) {
    const phase = stages[slot.phase];
    return slot.mixed ? [mixed, phase.mixed] : [queries, phase, phase[slot.kind]];
  }
  for (const slot of slots) if (!slot.change) for (const row of rows(slot)) row.planned++;
  const active = new Set();
  let stopped = false;
  let inFlight = 0;
  let checking = false;
  let current;
  let baseline;
  let start;
  let cut;
  let opened;
  let firstStop;
  let renewed;
  report.peak = 0;

  async function waitFor(due) {
    while (!stopped && !signal.aborted && performance.now() < due) {
      await delay(Math.max(1, due - performance.now()), null, { signal });
    }
  }

  function startControl(work, label) {
    const pending = work.catch(() => {
      stopped = true;
      report.controlFailure = label;
    }).finally(() => active.delete(pending));
    active.add(pending);
    return pending;
  }

  function closeStage() {
    if (!current) return;
    current.wallMs = ms(performance.now() - start);
    current.background = diff(sites.background, baseline.feed);
    current.protection = diff(sites.protectedWrites, baseline.protection);
    current = undefined;
  }

  async function transition(name, stage) {
    const offline = name === 'outage';
    const then = performance.now();
    await sites.cut(offline);
    const at = performance.now();
    stage.switchAckMs = ms(at - then);
    if (offline) cut = at;
    else opened = at;
    if (!continuous) {
      await samples.wait(offline);
      const ready = performance.now();
      stage.settleMs = ms(ready - at);
      if (offline) firstStop = ready;
      else renewed = ready;
    }
  }

  async function change(stage) {
    assert.ok(firstStop && !opened);
    stage.atChange = {
      sinceStopMs: ms(performance.now() - firstStop), started: stage.started,
      refused: stage.wire.refused, reads: stage.wire.groups[0].a + stage.wire.groups[0].b,
    };
    await samples.change();
    assert.ok(!opened);
    const check = report.controls.veto = await calls.veto();
    if (!check.blocked || check.reads || check.witness || check.unexpected || check.searches !== 1) {
      issues.knownWithdrawal++;
      stopped = true;
    }
  }

  async function page(slot, launched, queued) {
    if (slot.mixed) checking = true;
    else inFlight++;
    report.peak = Math.max(report.peak, inFlight);
    for (const row of rows(slot)) row.started++;
    let event;
    try {
      event = await calls.page(slot);
    } catch {
      event = { row: traffic(), kept: 0, issues: ['badResult'] };
    } finally {
      if (slot.mixed) checking = false;
      else inFlight--;
    }
    const end = performance.now();
    const elapsed = end - launched;
    const wire = event.row;
    if ((wire.searches > 1 || wire.witness || wire.unexpected) && !event.issues.includes('badWire')) {
      event.issues.push('badWire');
    }
    if (event.issues.length) {
      for (const error of event.issues) issues[error]++;
      stopped = true;
      event.status = 'wrong';
    } else if (elapsed >= 3000) event.status = 'timeout';
    for (const row of rows(slot)) record(row, event, queued, elapsed);
    if (slot.mixed) return;
    const stage = stages[slot.phase];
    stage.lastFinishMs = ms(slot.at - stage.offsetMs + queued + elapsed);
    const group = wire.groups[0];
    if (slot.phase === 'outage' && cut && group.a && group.b && !group.proved) firstStop ??= end;
    if (slot.phase === 'recovery' && opened && group.proved === 5) renewed ??= end;
  }

  const origin = performance.now();
  let base = origin;
  try {
    for (const slot of slots) {
      await waitFor(base + slot.at);
      if (signal.aborted || stopped) break;
      if (current !== stages[slot.phase]) {
        if (!continuous) await Promise.all(active);
        closeStage();
        if (signal.aborted || stopped) break;
        current = stages[slot.phase];
        current.offsetMs = slot.at;
        start = performance.now();
        baseline = structuredClone({ feed: sites.background, protection: sites.protectedWrites });
        if (slot.phase !== 'stable') {
          const changeState = startControl(transition(slot.phase, current), slot.phase);
          if (!continuous) {
            await changeState;
            base = performance.now() - slot.at;
          }
        }
      }
      if (signal.aborted || stopped) break;
      if (slot.change) {
        startControl(change(current), 'change');
        continue;
      }
      const now = performance.now();
      const queued = now - base - slot.at;
      const busy = slot.mixed ? checking : inFlight >= 8;
      const miss = queued > 250 || now >= base + config.seconds * 1000 ? 'late' : busy ? 'busy' : null;
      if (miss) {
        for (const row of rows(slot)) row.missed[miss]++;
      } else {
        const task = page(slot, now, queued).finally(() => active.delete(task));
        active.add(task);
      }
    }
    await waitFor(base + config.seconds * 1000);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await Promise.all([...active]);
    closeStage();
    report.wallMs = ms(performance.now() - origin);
    for (const row of [queries, mixed]) finish(row);
    for (const stage of Object.values(stages)) {
      for (const row of [stage, stage.hot, stage.spread, stage.mixed]) finish(row);
    }
    report.timing = {
      cutToStopMs: firstStop && ms(firstStop - cut),
      isolatedMs: opened && ms(opened - cut),
      restoreToProofMs: renewed && ms(renewed - opened),
      stoppedToProofMs: renewed && firstStop && ms(renewed - firstStop),
      cutAttemptsMs: sites.attempts.filter(item => item.event === 'cut').map(item => ms(item.at - cut)),
      restoredAnswersMs: sites.attempts.filter(item => item.event === 'answered' && item.at > opened)
        .map(item => ms(item.at - opened)),
    };
  }
  signal.throwIfAborted();
  assert.ok(!stopped && cut && firstStop && opened && renewed && report.timing.cutAttemptsMs.length);
  assert.ok(stages.outage.protection[0].accepted >= 2 && !sites.background[1].cut);
  assert.ok(stages.outage.wire.groups[0].live > 0 && stages.recovery.provedPages > 0);
}
