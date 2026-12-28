import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { category, queryFor } from './readers.mjs';

const actions = ['publish', 'edit', 'withdraw', 'ask', 'receive', 'taken'];
const writeStates = [
  'verified', 'pendingAcknowledged', 'pending', 'unavailableBeforeApproval',
  'conflict', 'cancelled', 'draft', 'unknown',
];
const statuses = ['complete', 'partial', 'timeout', 'capacity', 'other'];
const maxActive = 10;
const pageDeadline = 3000;

export function distribution(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const ms = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { n: sorted.length, p50: ms(.5), p95: ms(.95), p99: ms(.99), max: ms(1) };
}

function tally(planned) {
  return { planned, started: 0, complete: 0, partial: 0, timeout: 0, capacity: 0, other: 0 };
}

function finish(row) {
  row.notStarted = row.planned - row.started;
  assert.ok(row.notStarted >= 0 && statuses.reduce((sum, name) => sum + row[name], 0) === row.started);
  if (row.states) assert.equal(Object.values(row.states).reduce((a, b) => a + b), row.started);
}

function routeFor(i, { groups, indexShare, originShare }) {
  if (!indexShare) return { index: i % groups, group: i % groups };
  // The four route weights sum to 100. Step 37 visits every ticket exactly
  // once in each hundred, avoiding long bursts of adjacent identical routes.
  const ticket = (i * 37) % 100;
  const index = ticket < indexShare ? 0 : 1;
  const width = index === 0 ? indexShare : 100 - indexShare;
  const position = index === 0 ? ticket : ticket - indexShare;
  return { index, group: position < width * originShare / 100 ? 0 : 1 };
}

export function schedule(options) {
  const { rate, seconds, groups, posts, keys } = options;
  const sequences = Array(groups * groups).fill(0);
  const firstBlock = Array(groups * groups).fill(0);
  const nextBlock = Array(groups).fill(0);
  const slots = Array.from({ length: rate * seconds }, (_, i) => {
    const { index, group } = routeFor(i, options);
    const route = index * groups + group;
    const sequence = sequences[route]++;
    const kind = category(sequence);
    let block = 0;
    if (keys === 'distinct') {
      block = kind === 'next' ? firstBlock[route] : nextBlock[group]++ % (posts / 10);
      if (kind === 'first') firstBlock[route] = block;
    }
    return { at: i * 1000 / rate, index, group, route, sequence, block };
  });
  const cycles = Math.ceil(seconds / 30);
  for (let group = 0; group < groups; group++) {
    for (let i = 0; i < cycles; i++) {
      slots.push({ at: (i + .65) * seconds * 1000 / cycles, group, cycle: true });
    }
  }
  return { slots: slots.sort((a, b) => a.at - b.at), cycles };
}

function failure(error, report) {
  if (error?.code === 'CAPACITY') return 'capacity';
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return 'timeout';
  if (!['UNAVAILABLE', 'INVALID_RECORD', 'CONFLICT', 'UNSUPPORTED'].includes(error?.code)) {
    report.driverErrors++;
  }
  return 'other';
}

export async function runClock(options, clients, report, signal) {
  const { slots, cycles } = schedule(options);
  const queries = report.queries = {
    ...tally(options.rate * options.seconds), peakActive: 0, verifiedRecords: 0,
    withMore: 0, unexpectedEmpty: 0, partialCapacity: 0,
    missed: { late: 0, busy: 0, dependency: 0, cancelled: 0 },
  };
  const byGroup = report.byGroup = clients.map(() => tally(0));
  const byIndex = report.byIndex = clients.map(() => tally(0));
  const byRoute = report.byRoute = clients.flatMap((_, index) =>
    clients.map((_, group) => ({ index, group, ...tally(0) })));
  const byType = report.byType = Object.fromEntries(['hot', 'other', 'first', 'next'].map(k => [k, tally(0)]));
  const activity = report.activity = Object.fromEntries(actions.map(k => [k, tally(cycles * clients.length)]));
  for (const name of ['publish', 'edit', 'withdraw']) {
    activity[name].states = Object.fromEntries(writeStates.map(key => [key, 0]));
  }
  const times = Object.fromEntries(actions.map(k => [k, []]));
  const cursor = byRoute.map(() => new Map());
  const cycling = new Set();
  const pending = new Set();
  const queue = [];
  const all = [];
  const full = [];
  let active = 0;
  report.driverErrors = 0;
  for (const slot of slots) {
    if (slot.cycle) continue;
    byGroup[slot.group].planned++;
    byIndex[slot.index].planned++;
    byRoute[slot.route].planned++;
    byType[category(slot.sequence)].planned++;
  }

  async function measure(name, action) {
    const row = activity[name];
    const start = performance.now();
    row.started++;
    try {
      const value = await action();
      const ms = performance.now() - start;
      if (row.states) row.states.verified++;
      if (ms >= 12_000) row.timeout++;
      else {
        row.complete++;
        times[name].push(ms);
        return value;
      }
    } catch (error) {
      if (row.states) {
        const state = error?.state;
        row.states[writeStates.includes(state) && state !== 'verified' ? state : 'unknown']++;
      }
      row[failure(error, report)]++;
    }
  }

  function launch(work) {
    const task = work.catch(() => { report.driverErrors++; }).finally(() => pending.delete(task));
    pending.add(task);
  }

  async function page(run, { group, index, route, sequence }, started) {
    active++;
    queries.peakActive = Math.max(queries.peakActive, active);
    const rows = [queries, byGroup[group], byIndex[index], byRoute[route], byType[category(sequence)]];
    for (const row of rows) row.started++;
    let result;
    try {
      result = await run();
    } catch (error) {
      result = { status: failure(error, report) };
    }
    const elapsed = performance.now() - started;
    const state = elapsed >= pageDeadline ? 'timeout' : result.status;
    active--;
    for (const row of rows) row[state]++;
    all.push(elapsed);
    if (state === 'complete') full.push(elapsed);
    if (result.empty) queries.unexpectedEmpty++;
    if (state === 'partial' && result.limited) queries.partialCapacity++;
    if (state === 'complete' || state === 'partial') queries.verifiedRecords += result.records;
    if (state === 'complete' && result.cursor) {
      queries.withMore++;
      cursor[route].set(sequence + 5, result.cursor);
    }
  }

  const start = performance.now();
  const end = start + options.seconds * 1000;
  async function waitUntil(at) {
    while (!signal.aborted && performance.now() < at) {
      await delay(Math.max(1, at - performance.now()), undefined, { signal });
    }
  }

  try {
    for (const slot of slots) {
      const { at, group, index, route, sequence, block, cycle } = slot;
      const due = start + at;
      await waitUntil(due);
      if (signal.aborted) break;
      const now = performance.now();
      const late = now - due;
      const client = clients[group];
      if (cycle) {
        if (cycling.has(group) || now >= end || late > 250) continue;
        cycling.add(group);
        launch(client.cycle(measure).finally(() => cycling.delete(group)));
        continue;
      }
      const previous = cursor[route].get(sequence);
      cursor[route].delete(sequence);
      if (late > 250 || now >= end) queries.missed.late++;
      else if (active >= maxActive) queries.missed.busy++;
      else {
        const run = queryFor(client, sequence, previous, clients[index], block);
        if (!run) queries.missed.dependency++;
        else {
          queue.push(late);
          launch(page(run, slot, now));
        }
      }
    }
    await waitUntil(end);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await Promise.allSettled(pending);
    queries.wallMs = Math.round(performance.now() - start);
    queries.queueMs = distribution(queue);
    queries.elapsedMs = distribution(all);
    queries.completeMs = distribution(full);
    for (const name of actions) activity[name].completeMs = distribution(times[name]);
    for (const row of [queries, ...byGroup, ...byIndex, ...byRoute,
      ...Object.values(byType), ...Object.values(activity)]) finish(row);
    const missed = queries.missed;
    if (signal.aborted) missed.cancelled = queries.notStarted - missed.busy - missed.late - missed.dependency;
    assert.equal(queries.notStarted, Object.values(missed).reduce((a, b) => a + b));
  }
}
