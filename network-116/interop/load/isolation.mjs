// Only the opt-in G3 control calls these Linux helpers. No global affinity changes.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

export function allowedCpus(status) {
  const list = /^Cpus_allowed_list:[ \t]*([0-9,-]+)$/m.exec(status)?.[1];
  assert.ok(list && list.length <= 8192);
  const cpus = [];
  for (const range of list.split(',')) {
    assert.match(range, /^\d{1,5}(-\d{1,5})?$/);
    const [start, end = start] = range.split('-').map(Number);
    assert.ok(start > (cpus.at(-1) ?? -1) && end >= start && end <= 65535);
    assert.ok(cpus.length + end - start < 1024);
    for (let cpu = start; cpu <= end; cpu++) cpus.push(cpu);
  }
  return cpus;
}

function processTicks(stat) {
  // Field 2 (comm) can contain spaces and parentheses. utime and stime are 14 and 15.
  const end = stat.lastIndexOf(')');
  assert.ok(end > 0);
  const fields = stat.slice(end + 1).trim().split(/\s+/);
  assert.match(fields[11], /^\d+$/);
  assert.match(fields[12], /^\d+$/);
  const ticks = Number(fields[11]) + Number(fields[12]);
  assert.ok(Number.isSafeInteger(ticks) && ticks >= 0);
  return ticks;
}

export function snapshot(pid, cpus, proc = '/proc') {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const base = proc + '/' + pid;
  const threads = readdirSync(base + '/task');
  assert.ok(threads.length <= 1024 && threads.includes(String(pid)));
  for (const id of threads) {
    assert.match(id, /^\d+$/);
    const status = readFileSync(base + '/task/' + id + '/status', 'utf8');
    assert.deepEqual(allowedCpus(status), cpus);
  }
  return processTicks(readFileSync(base + '/stat', 'utf8'));
}

export function isolateCpu(report) {
  const row = report.isolation = { status: 'unavailable', reason: 'platform' };
  assert.equal(process.platform, 'linux');
  row.reason = 'affinityRead';
  const allowed = row.allowedCpus = allowedCpus(readFileSync('/proc/self/status', 'utf8'));
  row.reason = 'insufficientCpus';
  assert.ok(allowed.length >= 2);
  const driver = row.driver = { cpus: allowed.slice(0, 1), samples: 0 };
  const servers = row.servers = { cpus: allowed.slice(1), samples: 0 };
  row.reason = 'taskset';
  const taskset = ['/usr/bin/taskset', '/bin/taskset'].find(existsSync);
  assert.ok(taskset);
  const options = { env: {}, timeout: 2000, encoding: 'utf8' };
  row.reason = 'clockTicks';
  const hz = row.ticksPerSecond = Number(execFileSync('/usr/bin/getconf', ['CLK_TCK'],
    { ...options, stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.ok(Number.isSafeInteger(hz) && hz > 0 && hz <= 1_000_000);
  row.reason = 'driverAffinity';
  // Include Node's existing worker threads. Later threads inherit their creator's mask.
  execFileSync(taskset, ['-apc', String(driver.cpus[0]), String(process.pid)],
    { ...options, stdio: 'ignore' });
  row.reason = 'incomplete';
  let baseline;

  function spawnService(args, options) {
    // taskset execs Node in place, so the existing PID, signals and pipes still apply.
    return spawn(taskset, ['-c', servers.cpus.join(','), process.execPath, ...args], options);
  }

  function sample(sites) {
    row.reason = 'driverSample';
    const driverTicks = snapshot(process.pid, driver.cpus);
    row.reason = 'serviceSample';
    const siteTicks = sites.map(({ child }) => snapshot(child.pid, servers.cpus));
    driver.samples++;
    servers.samples++;
    if (!baseline) {
      baseline = { driverTicks, siteTicks };
      row.reason = 'incomplete';
      return;
    }
    const elapsed = (end, start) => {
      assert.ok(end >= start);
      return Math.round((end - start) * 1000 / hz);
    };
    driver.cpuMs = elapsed(driverTicks, baseline.driverTicks);
    servers.bySiteCpuMs = siteTicks.map((end, i) => elapsed(end, baseline.siteTicks[i]));
    servers.cpuMs = servers.bySiteCpuMs.reduce((sum, n) => sum + n, 0);
    row.status = 'verified';
    delete row.reason;
  }

  return { spawnService, sample };
}
