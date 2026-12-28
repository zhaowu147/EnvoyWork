import assert from 'node:assert/strict';
import { test } from 'node:test';
import { traffic } from '../../group-load/pages.mjs';
import { drive, plan } from '../clock.mjs';
import { inspect } from '../pages.mjs';
import { verdict } from '../run.mjs';

test('the 130 second plan has 7800 primary and 130 independent mixed slots, plus one mutation', () => {
  const slots = plan({ rate: 60, seconds: 130 });
  const main = slots.filter(slot => !slot.mixed && !slot.change);
  assert.equal(main.length, 7800);
  assert.ok(main.every(({ at }, id) => at === id * 1000 / 60));
  assert.equal(slots.filter(slot => slot.mixed).length, 130);
  const changes = slots.filter(slot => slot.change);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].phase, 'outage');
  assert.ok(changes[0].at > 60_000 && changes[0].at < 80_000);
  assert.equal(new Set(main.map(slot => slot.block * 8 + slot.term)).size, 129);
  for (let i = 0; i < 8; i++) assert.equal(main.filter(slot => slot.client === i).length, 975);
  for (const phase of ['stable', 'outage', 'recovery']) {
    assert.ok(slots.some(slot => slot.phase === phase && slot.mixed));
    for (const kind of ['hot', 'spread']) assert.ok(main.some(s => s.phase === phase && s.kind === kind));
  }
});

function examine(order, { mixed = false, live = [], status = 'partial', change, extra = {} } = {}) {
  const expected = Array.from({ length: 5 }, (_, i) => ({ signature: i, body: { version: 2 } }));
  const records = order.map(i => structuredClone(expected[i]));
  const evidence = order.map(i => ({
    rank: 1 + (4 - i) * 9,
    display: live.includes(i) ? undefined : { at: 10, until: 30_010, tip: 1 },
  }));
  const wire = traffic();
  wire.searches = 1;
  wire.searchBytes = 500;
  wire.groups[0].a = wire.groups[0].b = live.length;
  const page = {
    records, evidence, status, node: 'test', scope: 'mesh', coverage: 'local',
    cursor: null, incomplete: status === 'partial', ...extra,
  };
  change?.(page, wire);
  return inspect(page, { expected, mixed }, wire, 'test', 20);
}

test('a partial ordered subset or a zero-person limit stays distinct from a false full result', () => {
  const live = [0, 1, 2, 3, 4];
  assert.deepEqual(examine(live, { live, status: 'found' }), []);
  assert.deepEqual(examine([0, 2], { live: [0, 2], extra: { code: 'CAPACITY' } }), []);
  assert.deepEqual(examine([], { status: 'capacity' }), []);
  assert.ok(examine([0, 1], { status: 'found' }).includes('falseComplete'));
  assert.ok(examine([2, 0]).includes('badOrder'));
  assert.ok(examine([0], { change: page => page.records[0].body.version-- }).includes('badRecord'));
  assert.ok(examine([0], { change: page => page.evidence[0].display.until-- }).includes('badEvidence'));
  assert.ok(examine([0], { change: (_, wire) => wire.searches++ }).includes('badWire'));
});

test('mixed controls can lose only the live item, never heal a veto or injure the other group', () => {
  const mixed = true;
  assert.deepEqual(examine([1, 2, 3, 4], { mixed, live: [1] }), []);
  assert.deepEqual(examine([2, 3, 4], { mixed }), []);
  assert.ok(examine([0, 2, 3, 4], { mixed }).includes('knownWithdrawal'));
  assert.ok(examine([1, 2, 3], { mixed }).includes('healthyLoss'));
  assert.ok(examine([2, 3, 4], { mixed, live: [2] }).includes('healthyLoss'));
});

test('any lost primary page or absent control is reported as loss', () => {
  const report = {
    queries: { planned: 20, complete: 20, started: 20, wire: { searches: 20 } },
    mixed: { planned: 3, partial: 3, retained: [0, 0, 0, 0, 3, 0], wire: traffic() },
    phases: {
      stable: { hot: { provedPages: 1 }, spread: { provedPages: 1 }, wire: traffic() },
      outage: { wire: traffic() }, recovery: { provedPages: 1 },
    },
  };
  report.phases.outage.wire.groups[0].live = 4;
  assert.equal(verdict(report), 'measuredWithLoss');
  report.mixed.wire.groups[1].proved = 9;
  assert.equal(verdict(report), 'complete');
  report.mixed.retained[4]--;
  assert.equal(verdict(report), 'measuredWithLoss');
  report.mixed.retained[4]++;
  report.queries.complete--;
  assert.equal(verdict(report), 'measuredWithLoss');
});

test('an aborted window drains occupied slots without replacing late, busy or cancelled work', async () => {
  const report = { config: { rate: 60, seconds: 130 } };
  const sites = { attempts: [], background: [], protectedWrites: [] };
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  let launched = 0;
  function cancel() {
    controller.abort();
    pending.resolve();
  }
  const timeout = setTimeout(cancel, 2000);
  try {
    await assert.rejects(drive(report, sites, {}, {
      async page() {
        if (++launched === 8) setTimeout(cancel, 100);
        await pending.promise;
        return { status: 'capacity', kept: 0, issues: [], row: traffic() };
      },
    }, controller.signal), { name: 'AbortError' });
  } finally {
    clearTimeout(timeout);
  }
  const q = report.queries;
  assert.ok(q.missed.busy > 0 && q.missed.cancelled > 0);
  assert.equal(q.started, 8);
  assert.equal(q.started, q.finished);
  assert.equal(q.finished, q.capacity);
  assert.equal(q.planned, q.started + q.notStarted);
});
