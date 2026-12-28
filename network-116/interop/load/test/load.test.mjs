import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { schedule, distribution } from '../clock.mjs';
import { queryFor, category, readersPerGroup } from '../readers.mjs';
import { aggregate } from '../services.mjs';
import { writeFailure } from '../activity.mjs';

const cli = fileURLToPath(new URL('../run.mjs', import.meta.url));

test('absolute slots stay balanced and do not exhaust a single reader in the busy run', () => {
  for (const groups of [1, 2, 3]) {
    const { slots, cycles } = schedule({ rate: 60, seconds: 130, groups });
    const pages = slots.filter(slot => !slot.cycle);
    assert.equal(pages.length, 7800);
    assert.equal(cycles, 5);
    for (let group = 0; group < groups; group++) {
      const planned = slots.filter(s => s.cycle && s.group === group).map(s => Math.round(s.at));
      assert.deepEqual(planned, [16_900, 42_900, 68_900, 94_900, 120_900]);
    }
    assert.equal(slots.length - pages.length, cycles * groups);
    const bindings = Array.from({ length: groups }, () => Array(readersPerGroup).fill(0));
    for (const [i, { sequence, group, at }] of pages.entries()) {
      assert.equal(group, i % groups);
      assert.equal(at, i * 1000 / 60);
      if (category(sequence) === 'next') {
        const first = pages[i - 5 * groups];
        assert.equal(first.group, group);
        assert.equal(category(first.sequence), 'first');
      } else bindings[group][sequence % readersPerGroup]++;
    }
    assert.ok(Math.max(...bindings.flat()) < 1024);
  }
  assert.deepEqual(distribution([4, 2, 1, 3]), { n: 4, p50: 2, p95: 4, p99: 4, max: 4 });
  assert.equal(distribution([]), null);
});

test('write states keep acknowledged pending distinct and never infer a failed submission', () => {
  const unavailable = { code: 'UNAVAILABLE' };
  assert.equal(writeFailure({ status: 'pending', acknowledged: true }, true), 'pendingAcknowledged');
  assert.equal(writeFailure({ status: 'pending', acknowledged: false }, true), 'pending');
  assert.equal(writeFailure({ status: 'pending' }, true), 'pending');
  assert.equal(writeFailure(null, false, unavailable), 'unavailableBeforeApproval');
  assert.equal(writeFailure(null, true, unavailable), 'unknown');
  assert.equal(writeFailure({ status: 'conflict' }, false), 'conflict');
  assert.equal(writeFailure({ status: 'arbitrary' }, false), 'unknown');
});

test('a full first page with more is complete, a short final page never is', async () => {
  const records = Array.from({ length: 10 }, (_, i) => ({ body: { owner: i, text: 'term' } }));
  let payload;
  let response;
  const group = {
    readers: [{ find: async input => { payload = input; return response; } }],
    words: { all: 'term' }, node: 'local', originals: new Map(records.map(item => [item.body.owner, item])),
  };
  response = {
    status: 'partial', requestId: 'first', node: group.node, scope: 'mesh', coverage: 'local',
    cursor: 'next', records: records.slice(0, 5), evidence: Array(5), incomplete: false,
  };
  const first = await queryFor(group, 0)();
  assert.equal(first.status, 'complete');
  assert.equal(queryFor(group, 5), null);
  const next = queryFor(group, 5, first.cursor);
  response = { ...response, status: 'found', cursor: null, records: records.slice(5, 9), evidence: Array(4) };
  assert.equal((await next()).status, 'partial');
  assert.equal(payload.cursor, 'next');
  assert.equal(payload.requestId, 'first');
  response = { ...response, records: records.slice(5), evidence: Array(5) };
  assert.equal((await next()).status, 'complete');
  response = { ...response, records: records.slice(4, 9) };
  await assert.rejects(next);
  response = { ...response, status: 'capacity', records: [], evidence: [] };
  assert.equal((await next()).status, 'capacity');
});

test('G1 counters remain usable and G2 windows aggregate only fixed numeric fields', () => {
  const row = { requests: 4, ok: 2, rejected: 2, capacity: 2, unavailable: 0, durationUs: 25, maxUs: 11 };
  const event = { ...row, event: 'gateway_metrics', operations: { readBatch: row }, unknown: 'excluded' };
  const old = { total: {}, windows: 0 };
  aggregate(old, JSON.stringify(event));
  assert.deepEqual(old, { total: row, windows: 1, readBatch: row });
  const next = { total: {}, windows: 0 };
  for (const peakInFlight of [4, 2]) {
    aggregate(next, JSON.stringify({
      ...event, peakInFlight, readKeys: 10, capacityByReason: { read: 1, backend: 1 },
    }));
  }
  assert.equal(next.windows, 2);
  assert.equal(next.readKeys, 20);
  assert.equal(next.peakInFlight, 4);
  assert.equal(next.total.maxUs, 11);
  assert.deepEqual(next.capacityByReason, { read: 2, backend: 2 });
  assert.ok(!JSON.stringify(next).includes('excluded'));
  for (const capacityByReason of [{ read: 1 }, { arbitrary: 2 }]) {
    assert.throws(() => aggregate({ total: {}, windows: 0 },
      JSON.stringify({ ...event, readKeys: 10, peakInFlight: 4, capacityByReason })));
  }
});

test('reject external targets and unbounded parameters before creating any state', () => {
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-load-test-'));
  const reserve = '--single-read-reserve';
  for (const args of [
    ['--rate', '61'], ['--groups', '4'], ['--seconds', '0'], ['--origin', 'outside'],
    [reserve, '0'], [reserve, '25'], [reserve, '08'], [reserve, '1.5'], [reserve, '8', reserve, '8'],
  ]) {
    const child = spawnSync(process.execPath, [cli, ...args], { env: { TMPDIR: space.path }, encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.equal(JSON.parse(child.stdout).stage, 'options');
    assert.equal(child.stderr, '');
    assert.ok(!child.stdout.includes('outside'));
  }
  assert.deepEqual(readdirSync(space.path), []);
});

test('real loopback pair reports both reads, optional stats and a cleaned workspace', { timeout: 30_000 }, () => {
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-load-pair-'));
  const child = spawnSync(process.execPath, [cli, '--rate', '6', '--seconds', '2', '--groups', '1'], {
    env: { TMPDIR: space.path }, encoding: 'utf8', timeout: 25_000,
  });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  assert.ok(!/ew1:|http:|sqlite|signature|text"|requestId|cursor|\/tmp\//.test(child.stdout));
  const row = JSON.parse(child.stdout);
  assert.ok(!Object.hasOwn(row.config, 'singleReadReserve'));
  const q = row.queries;
  assert.ok(row.cleaned && row.driverErrors === 0 && q.complete > 0);
  assert.equal(q.planned, 12);
  assert.equal(q.started + q.notStarted, q.planned);
  assert.equal(q.started, q.complete + q.timeout + q.capacity + q.partial + q.other);
  assert.equal(row.readersPerGroup, 12);
  assert.equal(row.sites.length, 2);
  for (const site of row.sites) {
    assert.ok(site.readBatch.ok >= q.complete);
    if (site.readKeys !== undefined) assert.ok(site.readKeys >= q.complete * 5);
  }
  assert.equal(row.sites[1].meshSearch, undefined);
  assert.ok(Object.values(row.activity).every(action => action.planned === 1));
  for (const name of ['publish', 'edit', 'withdraw']) {
    const action = row.activity[name];
    assert.equal(Object.values(action.states).reduce((sum, n) => sum + n, 0), action.started);
    assert.equal(action.started + action.notStarted, action.planned);
  }
  assert.deepEqual(readdirSync(space.path), []);
});
