import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allowedCpus, snapshot } from '../isolation.mjs';
import { summarize } from '../report.mjs';

const cli = join(import.meta.dirname, '../run.mjs');
const small = ['--g3', '--groups', '1', '--rate', '6', '--seconds', '2'];
const linux = process.platform === 'linux';

function run(args, exitCode, prefix = []) {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'ew116-affinity-'));
  const [command, ...argv] = [...prefix, process.execPath, cli, ...args];
  const child = spawnSync(command, argv, {
    env: { TMPDIR: temp.path }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(child.status, exitCode);
  assert.equal(child.stderr, '');
  assert.doesNotMatch(child.stdout, /ew1:|http:|sqlite|signature|requestId|cursor|\/tmp\//);
  assert.deepEqual(readdirSync(temp.path), []);
  return JSON.parse(child.stdout);
}

test('Linux status uses permitted IDs, including gaps, and bounded ranges', () => {
  const status = cpus => 'Name:\tnode\nCpus_allowed_list:\t' + cpus + '\nMems_allowed_list:\t0\n';
  assert.deepEqual(allowedCpus(status('2,5-7,22')), [2, 5, 6, 7, 22]);
  assert.deepEqual(allowedCpus(status('0')), [0]);
  for (const invalid of ['', '0-1024', '1-2,2', '1,,3', '7-1', '4,1', '-1', '0,65536', '1;2']) {
    assert.throws(() => allowedCpus(status(invalid)));
  }
  assert.throws(() => allowedCpus('Mems_allowed_list:\t0-3'));
});

test('an unpinned worker invalidates a pinned leader and CPU time excludes child ticks', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'ew116-proc-'));
  const base = join(temp.path, '42');
  for (const tid of ['42', '43']) {
    const task = join(base, 'task', tid);
    mkdirSync(task, { recursive: true });
    writeFileSync(join(task, 'status'), 'Cpus_allowed_list:\t2,5-7\n');
  }
  const read = () => snapshot(42, [2, 5, 6, 7], temp.path);
  const stat = join(base, 'stat');
  writeFileSync(stat, '42 (node ) worker) R 1 2 3 4 5 6 7 8 9 10 12 23 45 56');
  assert.equal(read(), 35);
  writeFileSync(join(base, 'task/43/status'), 'Cpus_allowed_list:\t0-7\n');
  assert.throws(read);
  writeFileSync(join(base, 'task/43/status'), 'Cpus_allowed_list:\t2,5-7\n');
  writeFileSync(stat, '42 (node) R');
  assert.throws(read);
});

test('CPU control requires G3 and has no target, mask or duplicate options', () => {
  for (const args of [[], ['--g2'], ['--g3', '--isolate-cpu'], ['--g3', '--cpus', '0-3'],
    ['--g3', '--origin', 'outside']]) {
    const report = run([...args, '--isolate-cpu'], 1);
    assert.equal(report.stage, 'options');
    assert.ok(!report.isolation && !report.sites);
  }
});

function unavailable(report, reason) {
  assert.equal(report.stage, 'isolation');
  assert.equal(report.status, 'driverFailed');
  assert.ok(report.cleaned && !report.queries && !report.sites);
  assert.equal(report.isolation.status, 'unavailable');
  assert.equal(report.isolation.reason, reason);
  assert.equal(summarize(report).exitCode, 1);
}

function measured(report) {
  assert.ok(report.cleaned && report.driverErrors === 0);
  assert.equal(report.queries.planned, 12);
  assert.ok(report.queries.complete > 0);
  assert.equal(report.queries.started + report.queries.notStarted, 12);
  assert.equal(report.queries.queueMs.n, report.queries.started);
  assert.equal(report.queries.completeMs.n, report.queries.complete);
  assert.deepEqual(Object.keys(report.activity), ['publish', 'edit', 'withdraw', 'ask', 'receive', 'taken']);
  assert.ok([0, 2].includes(summarize(report).exitCode));
}

test('isolated G3 verifies actual masks on Linux or fails explicitly before traffic', () => {
  const args = [...small, '--isolate-cpu'];
  if (!linux) return unavailable(run(args, 1), 'platform');
  const allowed = allowedCpus(readFileSync('/proc/self/status', 'utf8'));
  if (allowed.length < 2) return unavailable(run(args, 1), 'insufficientCpus');
  const taskset = ['/usr/bin/taskset', '/bin/taskset'].find(existsSync);
  if (!taskset) return unavailable(run(args, 1), 'taskset');
  unavailable(run(args, 1, [taskset, '-c', String(allowed[0])]), 'insufficientCpus');
  if (!existsSync('/usr/bin/getconf')) return unavailable(run(args, 1), 'clockTicks');
  const report = run(args, 0);
  measured(report);
  assert.deepEqual(report.isolation.allowedCpus, allowed);
  assert.deepEqual(report.isolation.driver.cpus, allowed.slice(0, 1));
  assert.deepEqual(report.isolation.servers.cpus, allowed.slice(1));
  assert.deepEqual(summarize(report).isolation, report.isolation);
});

test('plain G3 keeps its original evidence and the reader rejects inconsistent isolation claims', () => {
  const report = run(small, 0);
  measured(report);
  assert.ok(!('isolateCpu' in report.config) && !('isolation' in report));
  assert.ok(!('isolation' in summarize(report)));
  const control = {
    status: 'verified', ticksPerSecond: 100, allowedCpus: [2, 4, 7],
    driver: { cpus: [2], samples: 2, cpuMs: 20 },
    servers: { cpus: [4, 7], samples: 2, cpuMs: 90, bySiteCpuMs: [40, 50] },
  };
  const input = { ...report, config: { ...report.config, isolateCpu: true } };
  const expected = summarize(report).exitCode;
  assert.equal(summarize({ ...input, isolation: control }).exitCode, expected);
  assert.equal(summarize(input).exitCode, 1);
  assert.equal(summarize({ ...report, isolation: control }).exitCode, 1);
  for (const change of [
    { status: 'unavailable' }, { ticksPerSecond: 0 }, { allowedCpus: [2, 2, 7] },
    { driver: { ...control.driver, cpus: [4] } }, { servers: { ...control.servers, samples: 1 } },
    { servers: { ...control.servers, bySiteCpuMs: [90] } }, { servers: { ...control.servers, cpuMs: 99 } },
  ]) {
    assert.equal(summarize({ ...input, isolation: { ...control, ...change } }).exitCode, 1);
  }
});
