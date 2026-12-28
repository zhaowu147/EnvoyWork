import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { schedule } from '../clock.mjs';
import { category, queryFor, readersPerGroup } from '../readers.mjs';
import { aggregate } from '../services.mjs';

const cli = join(import.meta.dirname, '../run.mjs');

test('skew axes and different keys are planned independently before issuing traffic', () => {
  for (const [indexShare, originShare, weights] of [
    [50, 100, [50, 0, 50, 0]], [100, 50, [50, 50, 0, 0]],
    [90, 90, [81, 9, 9, 1]], [100, 100, [100, 0, 0, 0]],
    [50, 90, [45, 5, 45, 5]], [90, 50, [45, 45, 5, 5]],
  ]) {
    const options = { rate: 60, seconds: 130, groups: 2, posts: 10000, indexShare, originShare };
    const pages = keys => schedule({ ...options, keys }).slots.filter(slot => !slot.cycle);
    const hot = pages('hot');
    const distinct = pages('distinct');
    const counts = [0, 0, 0, 0];
    const initial = new Map();
    const blocks = [0, 0];
    const bindings = [0, 1].map(() => Array(readersPerGroup).fill(0));
    for (const [i, slot] of distinct.entries()) {
      const { route, index, group, sequence, block } = slot;
      assert.equal(route, index * 2 + group);
      assert.equal(sequence, counts[route]++);
      assert.equal(hot[i].route, route);
      assert.equal(hot[i].block, 0);
      if (category(sequence) === 'next') {
        assert.equal(initial.get(route).block, block);
        assert.equal(initial.get(route).sequence + 5, sequence);
      } else {
        if (category(sequence) === 'first') initial.set(route, slot);
        assert.equal(block, blocks[group]++ % 1000);
        bindings[index][sequence % readersPerGroup]++;
      }
    }
    assert.deepEqual(counts, weights.map(weight => weight * 78));
    assert.ok(Math.max(...bindings.flat()) < 1024);
  }
});

test('cross-index continuation uses the original reader, condition, request and five other owners', async () => {
  const records = Array.from({ length: 10 }, (_, owner) => ({ body: { owner, text: 'second' } }));
  const group = {
    node: 'original', blocks: [{ all: 'first' }, { all: 'second' }],
    originals: new Map(records.map(item => [item.body.owner, item])),
  };
  let calls = 0;
  const entry = { node: 'entry', readers: [{
    async find(input) {
      calls++;
      const first = calls === 1;
      assert.deepEqual(input.must, [['second']]);
      assert.equal(input.requestId, first ? undefined : 'same');
      assert.equal(input.cursor, first ? undefined : 'more');
      return {
        status: first ? 'partial' : 'found', requestId: 'same', cursor: first ? 'more' : null,
        scope: 'mesh', coverage: 'local', node: 'entry', evidence: Array(5),
        records: first ? records.slice(0, 5) : records.slice(5),
      };
    },
  }] };
  const start = await queryFor(group, 0, undefined, entry, 1)();
  assert.equal(queryFor(group, 5, undefined, entry, 0), null);
  const result = await queryFor(group, 5, start.cursor, entry, 0)();
  assert.equal(result.status, 'complete');
  assert.equal(calls, 2);
});

test('storage gauges stay separate from merged keys and refuse unknown output fields', () => {
  const row = { requests: 1, ok: 1, rejected: 0, capacity: 0, unavailable: 0, durationUs: 21, maxUs: 21 };
  const window = { ...row, event: 'gateway_metrics', readKeys: 3, mergedKeys: 2,
    operations: { readBatch: row }, capacityByReason: {}, peakInFlight: 1 };
  const metrics = { windows: 0, total: {} };
  for (const active of [30, 29]) {
    aggregate(metrics, JSON.stringify(window));
    aggregate(metrics, JSON.stringify({
      event: 'storage_metrics', directory: { active, level: 'ok', ignored: 'unreported' },
      mesh: { sessions: 21, level: 'unreported' }, mail: { unavailable: true },
    }));
  }
  assert.equal(metrics.windows, 2);
  assert.equal(metrics.storageWindows, 2);
  assert.equal(metrics.readKeys, 6);
  assert.equal(metrics.mergedKeys, 4);
  assert.equal(metrics.storage.directory.active, 29);
  assert.equal(metrics.storage.mail.unavailable, true);
  assert.ok(!JSON.stringify(metrics).includes('unreported'));
  assert.throws(() => aggregate(metrics, JSON.stringify({ ...window, mergedKeys: -1 })));
  assert.throws(() => aggregate(metrics, JSON.stringify({ event: 'storage_metrics', mesh: { sessions: -1 } })));
});

test('reject duplicate, invalid or ambiguous comparisons before creating any services', () => {
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-boundaries-'));
  for (const args of [
    ['--g2', '--g3'], ['--g3', '--g3'], ['--keys', 'distinct'], ['--keys', 'other'],
    ['--posts', '10010'], ['--posts', '101'], ['--posts', '010'], ['--index-share', '50'],
    ['--groups', '2', '--origin-share', '95'], ['--groups', '3', '--index-share', '90'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { TMPDIR: space.path }, encoding: 'utf8', timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).stage, 'options');
  }
  assert.deepEqual(readdirSync(space.path), []);
});

test('real G3 cross-group reads issue no measured searches at the unused entry', { timeout: 35000 }, () => {
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-cross-'));
  const result = spawnSync(process.execPath, [cli, '--g3', '--groups', '2', '--index-share', '100',
    '--single-read-reserve', '8', '--seconds', '2', '--rate', '10', '--posts', '100', '--keys', 'distinct'],
  { env: { TMPDIR: space.path }, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.ok(!/ew1:|http:|sqlite|signature|text"|requestId|cursor|\/tmp\//.test(result.stdout));
  const row = JSON.parse(result.stdout);
  assert.ok(row.cleaned && row.driverErrors === 0);
  assert.equal(row.queries.planned, 20);
  assert.equal(row.config.originShare, 50);
  assert.equal(row.byIndex[1].started, 0);
  assert.equal(row.sites[2].meshSearch.requests, row.sites[2].setupSearches);
  assert.ok(row.byGroup.every(group => group.complete > 0));
  assert.equal(row.byRoute.reduce((n, item) => n + item.started, 0), row.queries.started);
  assert.ok(row.sites.every(site => site.storageWindows > 0 && site.mergedKeys >= 0
    && site.storage.mail.heldLimit === 4096 && site.storage.directory.sessionLimit === 8192));
  assert.ok(row.diskBytes.closed.length === 4 && row.diskBytes.closed.every(n => n > 0));
  assert.deepEqual(readdirSync(space.path), []);
});
