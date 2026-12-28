import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarize } from '../report.mjs';

function legacy() {
  const tally = { planned: 6, started: 5, notStarted: 1, complete: 3, capacity: 1, other: 0, timeout: 0, partial: 1 };
  const site = { readKeys: 16, mergedKeys: 6, capacityByReason: { read: 1 },
    readBatch: { requests: 5, ok: 4, capacity: 1 } };
  const activity = {};
  for (const op of ['publish', 'edit', 'withdraw', 'ask', 'receive', 'taken']) {
    activity[op] = { ...tally, planned: 1, started: 1, notStarted: 0, complete: 1, capacity: 0, partial: 0 };
  }
  return {
    config: { rate: 6, seconds: 1, groups: 1, g3: true }, stage: 'finished', status: 'measuredWithLoss',
    cleaned: true, driverErrors: 0, byGroup: [tally], byIndex: [tally], activity,
    sites: [{ ...site, setupSearches: 1, meshSearch: { requests: 6, ok: 6, capacity: 0 } }, site],
    queries: { ...tally, partialCapacity: 1, verifiedRecords: 19, unexpectedEmpty: 0,
      missed: { late: 0, busy: 0, dependency: 1, cancelled: 0 } },
  };
}

function proofSample(concentrated) {
  function row(n, fallback = 0, mixed = false) {
    const live = fallback * (concentrated ? 5 : 2);
    const proved = (n - fallback) * (mixed ? 1 : concentrated ? 5 : 2);
    const groups = [{ a: live, b: live, proved, live },
      { a: 0, b: 0, live: 0, proved: concentrated && !mixed ? 0 : n * 3 }];
    const common = { planned: n, started: n, notStarted: 0, missed: { late: 0, busy: 0, cancelled: 0 },
      complete: mixed ? 0 : n, partial: mixed ? n : 0, timeout: 0, capacity: 0, failed: 0,
      partialLimited: 0, wrong: 0, wire: { searches: n, witness: 0, unexpected: 0, refused: 0, groups } };
    if (concentrated) return { ...common, finished: n, unsupported: 0, unavailable: 0,
      retained: [0, 0, 0, 0, common.partial, common.complete], provedPages: mixed ? 0 : n - fallback };
    return { ...common, proofPages: n - fallback, fallbackPages: fallback, otherMix: 0,
      failure: { unavailable: 0, unsupported: 0, thrown: 0 } };
  }
  const controls = {};
  const phases = {};
  for (const key of ['stable', 'outage', 'recovery']) {
    const live = key === 'outage' ? 3 : 0;
    phases[key] = { ...row(6, live * 2), hot: row(3, live), spread: row(3, live) };
    if (concentrated) phases[key].mixed = row(1, 0, true);
    else controls[key] = { blocked: 1, searches: 1, originalReads: 0 };
  }
  const base = { planned: 18, config: { rate: 6, seconds: 3 }, queries: row(18, 6), phases,
    continuous: false, step: 'finished', status: 'complete', cleaned: true, controls };
  if (!concentrated) return base;
  const pair = reads => ({ a: { reads, limited: 0, writes: 2 }, b: { reads, limited: 0, writes: 0 } });
  return { ...base, stations: [pair(30), pair(0)], mixed: row(3, 0, true),
    controls: { veto: { blocked: true, reads: 0, searches: 1, witness: 0, unexpected: 0 },
      signedWithdrawalBoth: true, staleCopiesBoth: true,
      change: { witnessStopped: true, editConfirmedWhenChecked: false } },
    errors: { badRecord: 0, knownWithdrawal: 0, healthyLoss: 0, falseComplete: 0,
      badOrder: 0, badEvidence: 0, badWire: 0, badResult: 0 } };
}

test('count dependencies once, distinguish partial, capacity and activity loss', () => {
  const report = legacy();
  const summary = summarize(report);
  assert.equal(summary.exitCode, 2);
  assert.equal(summary.pages.completePercent, 50);
  assert.equal(summary.pages.notStarted, 1);
  assert.equal(summary.pages.missed.dependency, 1);
  assert.equal(summary.pages.partialLimited, 1);
  assert.equal(summary.pages.capacity, 1);
  assert.equal(summary.originalPressure, true);
  assert.equal(summary.indexPressure, false);
  Object.assign(report.activity.publish, { complete: 0, timeout: 1 });
  assert.equal(summarize(report).activity.publish.timeout, 1);
  report.queries.missed.busy = 1;
  assert.equal(summarize(report).exitCode, 1);
});

test('all phases and both sites must support the reported result', () => {
  for (const concentrated of [true, false]) {
    const input = proofSample(concentrated);
    assert.equal(summarize(input).exitCode, 0);
    input.phases.outage.wire.groups[0].a--;
    assert.equal(summarize(input).exitCode, 1);
    const wrong = proofSample(concentrated);
    wrong.queries.wrong++;
    wrong.queries.complete--;
    assert.equal(summarize(wrong).exitCode, 1);
  }
  const lost = proofSample(true);
  lost.mixed.retained = [0, 0, 0, 1, 2, 0];
  lost.phases.outage.mixed.retained = [0, 0, 0, 1, 0, 0];
  lost.mixed.wire.groups[0].proved--;
  lost.phases.outage.mixed.wire.groups[0].proved--;
  assert.equal(summarize(lost).exitCode, 2);
  lost.errors.knownWithdrawal++;
  assert.equal(summarize(lost).exitCode, 1);
});

test('CLI accepts local, bounded reports only and does not copy arbitrary data', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'local-report-'));
  const file = join(temp.path, 'report.json');
  const run = (path, code) => {
    const entry = fileURLToPath(new URL('../report.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [entry, path], { encoding: 'utf8', env: {}, timeout: 3000 });
    assert.equal(child.status, code);
    assert.equal(child.stderr, '');
    assert.equal(JSON.parse(child.stdout).exitCode, code);
    assert.ok(!child.stdout.includes(path) && !child.stdout.includes('sensitive'));
  };
  writeFileSync(file, JSON.stringify({ ...legacy(), note: 'sensitive' }), { mode: 0o600 });
  run(file, 2);
  writeFileSync(file, JSON.stringify(proofSample(false)));
  run(file, 0);
  symlinkSync(file, file + '.link');
  run(file + '.link', 1);
  writeFileSync(file, JSON.stringify({ ...legacy(), cleaned: false }));
  run(file, 1);
  const malformed = proofSample(true);
  malformed.controls.change.editConfirmedWhenChecked = 'sensitive';
  writeFileSync(file, JSON.stringify(malformed));
  run(file, 1);
  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
  run(file, 1);
});
