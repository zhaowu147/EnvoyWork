// Acceptance of the existing drivers' anonymous output. Never replay a request.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const activities = ['publish', 'edit', 'withdraw', 'ask', 'receive', 'taken'];
const stages = ['stable', 'outage', 'recovery'];
const basic = ['complete', 'partial', 'capacity', 'timeout'];
const g3Fields = [...basic, 'other'];
const count = (value, max = 1_000_000_000) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw Error('counter');
  return value;
};
const numbers = (row, names) => Object.fromEntries(names.map(key => [key, count(row[key])]));
const sum = values => values.reduce((total, n) => total + n, 0);

function check(ok) {
  if (!ok) throw Error('inconsistent');
}

function tally(row, outcomes) {
  const result = numbers(row, ['planned', 'started', 'notStarted', ...outcomes]);
  check(result.planned === result.started + result.notStarted);
  check(result.started === sum(outcomes.map(k => result[k])));
  return result;
}

function partition(parent, rows) {
  for (const key of Object.keys(parent)) check(parent[key] === sum(rows.map(row => row[key])));
}

function pages(row, family) {
  const legacy = family === 'g3';
  const extra = family === 'concentrated' ? ['unavailable', 'unsupported'] : [];
  const totals = tally(row, legacy ? g3Fields : [...basic, 'failed', 'wrong', ...extra]);
  const missed = numbers(row.missed, ['late', 'busy', 'cancelled', ...(legacy ? ['dependency'] : [])]);
  check(sum(Object.values(missed)) === totals.notStarted);
  const partialLimited = count(legacy ? row.partialCapacity : row.partialLimited, totals.partial);
  const completePercent = totals.planned ? Number((100 * totals.complete / totals.planned).toFixed(3)) : null;
  return { ...totals, missed, partialLimited, completePercent };
}

function isolation(row, sites) {
  check(row.status === 'verified' && Array.isArray(row.allowedCpus)
    && row.allowedCpus.length >= 2 && row.allowedCpus.length <= 1024);
  const allowedCpus = row.allowedCpus.map((n, i) => {
    check(count(n, 65535) > (row.allowedCpus[i - 1] ?? -1));
    return n;
  });
  function side(sample, cpus) {
    check(sample.samples === 2 && Array.isArray(sample.cpus) && sample.cpus.length === cpus.length
      && cpus.every((n, i) => sample.cpus[i] === n));
    return { cpus, samples: 2, cpuMs: count(sample.cpuMs) };
  }
  const driver = side(row.driver, allowedCpus.slice(0, 1));
  const servers = side(row.servers, allowedCpus.slice(1));
  const perSite = row.servers.bySiteCpuMs;
  check(Array.isArray(perSite) && perSite.length === sites);
  servers.bySiteCpuMs = perSite.map(n => count(n));
  check(sum(servers.bySiteCpuMs) === servers.cpuMs);
  const ticksPerSecond = count(row.ticksPerSecond, 1_000_000);
  check(ticksPerSecond);
  return { status: 'verified', allowedCpus, driver, servers, ticksPerSecond };
}

function g3(report, out) {
  const groups = count(report.config.groups, 3);
  const { sites, byIndex, byGroup, activity, config, queries } = report;
  check(groups && sites.length === groups * 2 && byIndex.length === groups && byGroup.length === groups);
  if (Object.hasOwn(config, 'isolateCpu') || Object.hasOwn(report, 'isolation')) {
    check(config.isolateCpu === true);
    out.isolation = isolation(report.isolation, sites.length);
  }
  const total = tally(queries, g3Fields);
  out.byIndex = byIndex.map(row => tally(row, g3Fields));
  out.byGroup = byGroup.map(row => tally(row, g3Fields));
  partition(total, out.byIndex);
  partition(total, out.byGroup);
  out.verifiedRecords = count(queries.verifiedRecords, 5 * (total.complete + total.partial));
  check(out.verifiedRecords >= 5 * total.complete + total.partial);
  out.unexpectedEmpty = count(queries.unexpectedEmpty, total.started);
  out.driverErrors = count(report.driverErrors);
  // G3 currently exposes driver errors, not a per-page wrong count.
  out.pages.wrong = Object.hasOwn(queries, 'wrong') ? count(queries.wrong) : null;
  out.activity = {};
  for (const name of activities) {
    const row = out.activity[name] = tally(activity[name], g3Fields);
    check(row.planned === Math.ceil(config.seconds / 30) * groups);
    const { states } = activity[name];
    if (states) {
      row.states = numbers(states, ['verified', 'pendingAcknowledged', 'pending', 'unavailableBeforeApproval',
        'conflict', 'cancelled', 'draft', 'unknown']);
      check(sum(Object.values(row.states)) === row.started && row.states.verified >= row.complete);
    }
  }
  out.sites = sites.map((site, i) => {
    const group = byGroup[Math.floor(i / 2)];
    const index = byIndex[Math.floor(i / 2)];
    const keys = numbers(site, ['readKeys', 'mergedKeys']);
    const batch = site.readBatch === undefined ? null : numbers(site.readBatch, ['requests', 'ok', 'capacity']);
    if (batch) check(batch.ok >= group.complete && batch.ok + batch.capacity <= batch.requests
      && batch.requests <= group.started);
    else check(!group.complete);
    check(keys.readKeys + keys.mergedKeys >= group.complete * 5);
    if (i % 2) check((site.meshSearch?.requests ?? 0) === 0);
    else {
      const setup = count(site.setupSearches);
      check(count(site.meshSearch.ok) >= setup + index.complete
        && count(site.meshSearch.requests) <= setup + index.started && site.meshSearch.ok <= site.meshSearch.requests);
    }
    const readLimited = Object.hasOwn(site.capacityByReason, 'read') ? count(site.capacityByReason.read) : 0;
    const searchLimited = site.meshSearch ? count(site.meshSearch.capacity) : null;
    return { ...keys, batch, readLimited, searchLimited };
  });
  out.originalPressure = out.sites.some(site => site.readLimited || site.batch?.capacity);
  out.indexPressure = out.sites.some(site => site.searchLimited);
  check(!out.driverErrors && !out.pages.wrong);
  return !out.unexpectedEmpty && activities.every(k => out.activity[k].complete === out.activity[k].planned);
}

function evidence(row, family) {
  const result = pages(row, family);
  const wire = row.wire;
  check(wire.groups.length === 2 && wire.unexpected === 0 && wire.witness === 0);
  result.searches = count(wire.searches, row.started);
  result.refused = count(wire.refused);
  result.groups = wire.groups.map(g => {
    const pair = numbers(g, ['a', 'b', 'proved', 'live']);
    check(pair.live <= Math.min(pair.a, pair.b));
    return pair;
  });
  check(result.searches >= row.complete + row.partial);
  const verified = sum(result.groups.map(pair => pair.proved + pair.live));
  check(verified >= row.complete * 5 && verified <= row.started * 5);
  if (family === 'group-load') {
    result.failure = numbers(row.failure, ['unavailable', 'unsupported', 'thrown']);
    check(row.failed === sum(Object.values(result.failure)));
    result.proofPages = count(row.proofPages);
    result.fallbackPages = count(row.fallbackPages);
    check(row.complete === result.proofPages + result.fallbackPages + count(row.otherMix));
  } else {
    result.proofPages = count(row.provedPages, row.complete);
    check(row.finished === row.started && Array.isArray(row.retained) && row.retained.length === 6);
    result.retained = row.retained.map(v => count(v, row.started));
    check(sum(result.retained) === row.started && result.retained[5] >= row.complete);
    check(result.retained[5] <= row.complete + row.timeout);
    if (!row.wrong) check(sum(result.retained.map((n, i) => n * i)) === verified);
  }
  return result;
}

function checkPhases(all, parts) {
  const fields = ['planned', 'started', 'notStarted', ...basic, 'wrong', 'failed', 'partialLimited',
    'searches', 'refused', 'proofPages', ...('fallbackPages' in all ? ['fallbackPages'] : ['unavailable', 'unsupported'])];
  partition(numbers(all, fields), parts);
  partition(all.missed, parts.map(part => part.missed));
  if (all.retained) partition(all.retained, parts.map(part => part.retained));
  if (all.failure) partition(all.failure, parts.map(part => part.failure));
  all.groups.forEach((group, i) => partition(group, parts.map(part => part.groups[i])));
}

function proofs(report, out) {
  const { family } = out;
  const { controls, config, phases } = report;
  check([6, 60].includes(config.rate) && config.seconds >= 3 && config.seconds <= 130);
  check(report.planned === out.pages.planned && report.continuous === (config.seconds >= 120));
  out.continuous = report.continuous;
  out.pages = evidence(report.queries, family);
  out.phases = {};
  const third = Math.floor(config.seconds / 3);
  for (const name of stages) {
    const phase = phases[name];
    const section = out.phases[name] = evidence(phase, family);
    check(section.planned === config.rate * (name === 'recovery' ? config.seconds - 2 * third : third));
    checkPhases(section, [evidence(phase.hot, family), evidence(phase.spread, family)]);
  }
  checkPhases(out.pages, Object.values(out.phases));
  const { stable, outage, recovery } = out.phases;
  check(out.pages.wrong === 0);
  const proofKey = family === 'group-load' ? 'proofPages' : 'provedPages';
  const hotAndSpread = phases.stable.hot[proofKey] > 0 && phases.stable.spread[proofKey] > 0;
  if (family === 'group-load') {
    for (const name of stages) {
      const veto = controls[name];
      check(veto.blocked === 1 && veto.originalReads === 0 && veto.searches === 1);
    }
    return hotAndSpread && !stable.fallbackPages && outage.fallbackPages > 0
      && recovery.proofPages > 0 && !report.queries.otherMix
      && (out.continuous || (outage.fallbackPages === outage.planned && recovery.proofPages === recovery.planned));
  }
  check(controls.veto.blocked === true && controls.veto.reads === 0 && controls.veto.searches === 1
    && controls.veto.witness === 0 && controls.veto.unexpected === 0 && controls.signedWithdrawalBoth === true
    && controls.staleCopiesBoth === true && controls.change.witnessStopped === true);
  for (const key of ['badRecord', 'knownWithdrawal', 'healthyLoss', 'falseComplete',
    'badOrder', 'badEvidence', 'badWire', 'badResult']) check(report.errors[key] === 0);
  out.mixed = evidence(report.mixed, family);
  checkPhases(out.mixed, stages.map(k => evidence(phases[k].mixed, family)));
  check(out.mixed.planned === config.seconds && !out.mixed.wrong && !out.mixed.complete);
  check(report.stations.length === 2);
  out.stations = report.stations.map((pair, i) => ['a', 'b'].map(side => {
    const site = numbers(pair[side], ['reads', 'limited', 'writes']);
    check(site.limited <= site.reads);
    check(site.reads <= out.pages.groups[i][side] + out.mixed.groups[i][side]);
    return site;
  }));
  out.originalPressure = out.stations.flat().some(site => site.limited > 0);
  check(typeof controls.change.editConfirmedWhenChecked === 'boolean');
  out.change = {
    confirmedAtCheck: controls.change.editConfirmedWhenChecked,
    withdrawalChecked: controls.signedWithdrawalBoth,
  };
  return hotAndSpread && !stable.groups[0].a && !stable.groups[0].b
    && outage.groups[0].live > 0 && recovery.proofPages > 0 && out.mixed.partial === out.mixed.planned
    && out.mixed.retained[4] === out.mixed.planned && out.mixed.groups[1].proved === 3 * out.mixed.planned;
}

export function summarize(report) {
  const out = { status: 'invalid', exitCode: 1 };
  try {
    const { config, queries, status } = report;
    const family = config.g3 === true ? 'g3' : report.mixed ? 'concentrated' : 'group-load';
    out.family = family;
    out.rate = count(config.rate, 60);
    out.seconds = count(config.seconds, 150);
    check(out.rate && out.seconds);
    out.pages = pages(queries, family);
    check(out.pages.planned === out.rate * out.seconds);
    const healthy = family === 'g3' ? g3(report, out) : proofs(report, out);
    check(report.cleaned === true && (family === 'g3' ? report.stage : report.step) === 'finished');
    check(['complete', 'measuredWithLoss'].includes(status));
    const passed = healthy && out.pages.complete === out.pages.planned && status === 'complete';
    out.status = passed ? 'complete' : 'measuredWithLoss';
    out.exitCode = passed ? 0 : 2;
  } catch {
    // Only these categories and previously checked counters can leave the process.
    if (out.pages?.wrong || out.driverErrors) out.issue = 'verification';
    else if (report?.cleaned !== true || !['complete', 'measuredWithLoss'].includes(report?.status)) {
      out.issue = 'driver';
    } else out.issue = 'evidence';
  }
  return out;
}

function read(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.size > 0 && info.size <= 1024 * 1024);
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0);
      offset += n;
    }
    check(!readSync(fd, Buffer.alloc(1)));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

if (import.meta.main) {
  let result;
  try {
    check(process.argv.length === 3);
    result = summarize(read(process.argv[2]));
  } catch {
    result = { status: 'invalid', issue: 'input', exitCode: 1 };
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.exitCode;
}
