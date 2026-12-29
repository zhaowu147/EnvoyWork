import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPlanner, place, plan } from '../placement.mjs';

const site = { capacity: 240, load: 0, reserve: 20 };
const pair = [site, site];
const input = { pagesPerSecond: 60, recordsPerPage: 5, pairs: [pair] };

function run(value, status = 0) {
  const script = fileURLToPath(new URL('../placement.mjs', import.meta.url));
  const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + script, script], {
    env: {}, input: typeof value === 'string' ? value : JSON.stringify(value), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, status);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

test('five verified records per page require 300 keys at both original sites at 60 pages/s', () => {
  assert.deepEqual(run(input), {
    status: 'defer', demand: 300, room: 220, shortfall: 80,
    limits: [{ pair: 0, room: 220, pressure: 0 }], recommendation: [],
  });
  const forty = run({ ...input, pagesPerSecond: 40 });
  assert.equal(forty.status, 'fit');
  assert.deepEqual(forty.recommendation, [{ pair: 0, keysPerSecond: 200 }]);
  assert.deepEqual(run({ ...input, pairs: [pair, pair] }).recommendation,
    [{ pair: 0, keysPerSecond: 150 }, { pair: 1, keysPerSecond: 150 }]);
});

test('one busy or missing original site controls its pair even when another pair can help', () => {
  const busy = { ...site, load: 300 };
  const rows = [[site, busy], [site, { ...site, capacity: 0, reserve: 0 }], pair];
  const report = plan({ ...input, pagesPerSecond: 44, pairs: rows });
  assert.equal(report.limits[0].pressure, 80);
  assert.equal(report.room, 220);
  assert.deepEqual(report.recommendation, [{ pair: 2, keysPerSecond: 220 }]);
  assert.equal(plan({ ...input, pairs: rows }).status, 'defer');
});

test('bounded proportional planning covers exactly the request without consuming a reserve', () => {
  const pairs = Array.from({ length: 32 }, (_, i) => [site, { ...site, load: 7 * i }]);
  for (let p = 1; p <= 800; p++) {
    const { room, demand, recommendation } = plan({ ...input, pagesPerSecond: p, pairs });
    assert.equal(recommendation.reduce((n, item) => n + item.keysPerSecond, 0), demand <= room ? demand : 0);
    for (const item of recommendation) assert.ok(item.keysPerSecond <= 220 - 7 * item.pair);
  }
});

test('only anonymous integer counts are accepted, with no index multiplier or error echo', () => {
  for (const invalid of [
    { ...input, indexes: 2 }, { ...input, pairs: [] }, { ...input, pairs: [pair.slice(1)] },
    { ...input, pairs: Array(33).fill(pair) }, { ...input, pagesPerSecond: 1.1 },
    { ...input, recordsPerPage: 21 }, { ...input, pairs: [[site, { ...site, capacity: 241 }]] },
    { ...input, pairs: [[site, { ...site, load: -1 }]] }, { ...input, pairs: [[site, { ...site, reserve: '0' }]] },
  ]) assert.throws(() => plan(invalid));
  for (const bad of ['{', ' '.repeat(16385) + JSON.stringify(input), { ...input, address: 'redact' }]) {
    assert.deepEqual(run(bad, 1), { error: 'INVALID_INPUT' });
  }
});

test('60 groups of five remain whole and split 50/50 across two willing original pairs', () => {
  const request = { units: Array(60).fill(5), pairs: [pair, pair] };
  const result = place(request);
  assert.deepEqual(run(request), result);
  assert.equal(result.status, 'fit');
  assert.equal(result.demand, 300);
  assert.deepEqual(result.assignments, request.units.map((_, i) => i % 2));
  assert.deepEqual(result.recommendation, [
    { pair: 0, keysPerSecond: 150 }, { pair: 1, keysPerSecond: 150 },
  ]);
  assert.deepEqual(result.limits.map(row => row.remaining), [70, 70]);
  assert.deepEqual(result.limits.map(row => row.siteRemaining), [[70, 70], [70, 70]]);
});

test('asymmetric reserves and existing traffic constrain each site, preserving input order', () => {
  const request = {
    units: [30, 105, 30, 10],
    pairs: [
      [{ capacity: 240, load: 90, reserve: 30 }, { capacity: 200, load: 10, reserve: 40 }],
      [{ capacity: 200, load: 50, reserve: 80 }, { capacity: 240, load: 100, reserve: 80 }],
      [site, { ...site, load: 300 }],
      [{ ...site, capacity: 0, reserve: 0 }, site],
    ],
  };
  const original = structuredClone(request);
  const result = place(request);
  assert.deepEqual(request, original);
  assert.equal(result.status, 'fit');
  assert.deepEqual(result.assignments, [1, 0, 1, 0]);
  assert.deepEqual(result.limits, [
    { pair: 0, room: 120, pressure: 0, remaining: 5, siteRemaining: [5, 35] },
    { pair: 1, room: 60, pressure: 0, remaining: 0, siteRemaining: [10, 0] },
    { pair: 2, room: 0, pressure: 80, remaining: 0, siteRemaining: [220, 0] },
    { pair: 3, room: 0, pressure: 0, remaining: 0, siteRemaining: [0, 220] },
  ]);
  assert.deepEqual(result.recommendation, [
    { pair: 0, keysPerSecond: 115 }, { pair: 1, keysPerSecond: 60 },
  ]);
});

function twoPairs(capacity) {
  const free = { capacity, load: 0, reserve: 0 };
  return [[free, free], [free, free]];
}

test('the tighter-fit pass starts from scratch when balanced packing strands a unit', () => {
  const result = place({ units: [3, 3, 2, 2, 2], pairs: twoPairs(6) });
  assert.equal(result.status, 'fit');
  assert.deepEqual(result.assignments, [0, 0, 1, 1, 1]);
  assert.deepEqual(result.limits.map(row => row.remaining), [0, 0]);
});

test('a shortfall, a hot unit and a failed packing all withhold every assignment', () => {
  for (const [units, pairs, reason, missing] of [
    [Array(60).fill(5), twoPairs(240).slice(0, 1), 'capacity', 60],
    [[300], twoPairs(240), 'unit', 0],
    [[4, 4, 4], twoPairs(6), 'unplaced', 0],
    // A feasible 8+6+4 and 7+5+4+2 is missed by both heuristics.
    [[8, 7, 6, 5, 4, 4, 2], twoPairs(18), 'unplaced', 0],
  ]) {
    const result = place({ units, pairs });
    assert.equal(result.status, 'defer');
    assert.equal(result.reason, reason);
    assert.equal(result.shortfall, missing);
    assert.deepEqual(result.assignments, []);
    assert.deepEqual(result.recommendation, []);
    for (const limit of result.limits) {
      assert.equal(limit.remaining, limit.room);
      assert.deepEqual(limit.siteRemaining, [limit.room, limit.room]);
    }
  }
});

test('whole-unit inputs remain bounded, anonymous and separate from aggregate estimates', () => {
  const request = { units: [5], pairs: [pair] };
  for (const units of [[], [0], [-1], [0.5], ['5'], [1_000_001], Array(2), Array(4097).fill(1)]) {
    assert.throws(() => place({ ...request, units }));
  }
  assert.throws(() => place({ units: [5], pairs: Array(33).fill(pair) }));
  assert.throws(() => place({ units: [5], pairs: [[site, { ...site, capacity: 241 }]] }));
  for (const bad of [
    { ...input, units: [5] }, { ...request, indexes: 2 }, { ...request, units: [{ label: 'redact', keys: 5 }] },
    { units: [5], pairs: [[site, { ...site, address: 'redact' }]] },
  ]) {
    assert.throws(() => place(bad));
    assert.deepEqual(run(bad, 1), { error: 'INVALID_INPUT' });
  }
});

test('60 successive approvals use local headroom, including asymmetric original sites', () => {
  const smaller = { capacity: 220, load: 90, reserve: 20 };
  for (const [other, expected, left] of [
    [site, [150, 150], [[70, 70], [70, 70]]],
    [smaller, [200, 100], [[20, 20], [120, 10]]],
  ]) {
    const planner = createPlanner({ revision: 1, pairs: [pair, [site, other]] });
    for (let i = 0; i < 60; i++) {
      const proposal = planner.propose(5);
      assert.equal(proposal.status, 'proposed');
      if (other === site) assert.equal(proposal.pair, i % 2);
      const before = planner.status().limits[proposal.pair];
      assert.equal(proposal.remaining, before.remaining - 5);
      assert.equal(planner.confirm(proposal, true), true);
    }
    const { limits } = planner.status();
    assert.deepEqual(limits.map(row => row.approved), expected);
    assert.deepEqual(limits.map(row => row.siteRemaining), left);
  }
});

test('only an explicit decision on the latest local suggestion can consume room once', () => {
  const start = { revision: 1, pairs: twoPairs(10) };
  const planner = createPlanner(start);
  const original = planner.status();
  const old = planner.propose(5);
  const next = planner.propose(5);
  assert.ok(Object.isFrozen(next));
  assert.deepEqual(old, next);
  for (const stale of [old, { ...next }, createPlanner(start).propose(5)]) {
    assert.throws(() => planner.confirm(stale, true), /STALE/);
  }
  for (const consent of [undefined, 1, 'yes', {}, null]) {
    assert.throws(() => planner.confirm(next, consent), /INVALID/);
  }
  assert.equal(planner.confirm(next, false), false);
  assert.throws(() => planner.confirm(next, true), /STALE/);
  assert.deepEqual(planner.status(), original);
  const accepted = planner.propose(5);
  assert.equal(accepted.pair, 0);
  planner.confirm(accepted, true);
  assert.throws(() => planner.confirm(accepted, true), /STALE/);
  assert.deepEqual(planner.status().limits.map(row => row.approved), [5, 0]);
});

test('defer replaces an open proposal and never splits a unit across the remaining sites', () => {
  const planner = createPlanner({ revision: 1, pairs: twoPairs(8) });
  for (const keys of [5, 5]) planner.confirm(planner.propose(keys), true);
  const last = planner.propose(3);
  const blocked = planner.propose(4);
  assert.deepEqual(blocked, { status: 'defer', revision: 1, keysPerSecond: 4 });
  assert.throws(() => planner.confirm(last, true), /STALE/);
  assert.throws(() => planner.confirm(blocked, true), /STALE/);
  assert.deepEqual(planner.status().limits.map(row => row.remaining), [3, 3]);
  for (const keys of [3, 3]) planner.confirm(planner.propose(keys), true);
  assert.equal(planner.propose(1).status, 'defer');
  assert.deepEqual(planner.status().limits.map(row => row.remaining), [0, 0]);
});

test('a complete observation replaces local totals once and invalidates the previous suggestion', () => {
  const initial = { revision: 7, pairs: twoPairs(20) };
  const planner = createPlanner(initial);
  initial.pairs[0][0].load = 20;
  const first = planner.propose(5);
  planner.confirm(first, true);
  const pending = planner.propose(5);
  const seen = planner.status();
  assert.equal(seen.limits[0].remaining, 15);
  seen.limits[0].siteRemaining[0] = 0;
  seen.limits[0].approved = 0;
  const updated = { revision: 8, pairs: twoPairs(20), included: [5, 0] };
  updated.pairs[0] = [{ capacity: 20, reserve: 0, load: 5 }, { capacity: 20, reserve: 3, load: 6 }];
  const before = planner.status();
  for (const invalid of [
    { ...updated, revision: 6 }, { ...updated, revision: 7 },
    { ...updated, included: [0, 0] }, { ...updated, included: [5, 1] },
    { ...updated, pairs: twoPairs(20) }, { ...updated, included: [5] },
    { ...updated, pairs: [updated.pairs[0]], included: [5] },
    { ...updated, pairs: [[updated.pairs[0][0], { ...site, load: 4 }], pair] },
    { ...updated, included: [5, -1] }, { ...updated, revision: 8.5 },
    { ...updated, extra: 1 }, { revision: 8, pairs: updated.pairs },
  ]) {
    assert.throws(() => planner.refresh(invalid));
    assert.deepEqual(planner.status(), before);
  }
  planner.refresh(updated);
  assert.throws(() => planner.confirm(pending, true), /STALE/);
  updated.pairs[0][0].load = 20;
  assert.deepEqual(planner.status(), {
    revision: 8,
    limits: [
      { pair: 0, room: 11, pressure: 0, approved: 0, remaining: 11, siteRemaining: [15, 11] },
      { pair: 1, room: 20, pressure: 0, approved: 0, remaining: 20, siteRemaining: [20, 20] },
    ],
  });
  const next = planner.propose(5);
  assert.equal(next.pair, 1);
  planner.confirm(next, true);
  assert.deepEqual(planner.status().limits.map(row => row.approved), [0, 5]);
});

test('successive placement rejects non-count state and keeps a fixed observation bounded', () => {
  const start = { revision: 1, pairs: [pair] };
  for (const input of [
    null, { ...start, revision: 0 }, { ...start, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...start, pairs: Array(33).fill(pair) }, { ...start, pairs: [[site, null]] },
    { ...start, address: 'redact' }, { ...start, approved: [5] },
  ]) assert.throws(() => createPlanner(input), /INVALID/);
  const planner = createPlanner(start);
  for (const unit of [0, -1, 1.5, 1_000_001, '5', { keys: 5 }, [5]]) {
    assert.throws(() => planner.propose(unit), /INVALID/);
  }
  planner.confirm(planner.propose(220), true);
  assert.equal(planner.propose(1).status, 'defer');
  assert.deepEqual(planner.status().limits[0].siteRemaining, [0, 0]);
});
