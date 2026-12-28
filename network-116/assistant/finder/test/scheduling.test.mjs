import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { verifyPage } from '../index.mjs';

test('group scheduling reserves the last live keys without raising the serial action or page limit', async t => {
  // A deterministic clock for the scheduling unit only. The loopback cases
  // in mesh/test/groups.test.mjs use public interfaces and actual gateways.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const row = pair => ({ record: { body: { pair } } });
  const slow = Array.from({ length: 4 }, () => row('first'));
  const healthy = Array.from({ length: 4 }, () => row('last'));
  const turns = [];
  const reader = {
    history: { current: () => true },
    async read(item, deadline) {
      assert.ok(deadline <= 8000 && now < deadline);
      const stalled = slow.includes(item);
      turns.push(stalled ? 1 : 2);
      now = Math.min(deadline, now + (stalled ? 3000 : 100));
      return stalled ? { failed: true, item: null } : { item };
    },
  };
  const results = await verifyPage(reader, [...slow, ...healthy], 8000);
  assert.ok(now <= 8000);
  assert.ok(healthy.every(item => results.get(item)?.item === item));
  assert.deepEqual(turns.slice(0, 5), [1, 2, 2, 2, 2]);
  assert.equal(turns.length, 7);
});

test('a stalled group with more work does not reserve a second share before another gets its first', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const row = pair => ({ record: { body: { pair } } });
  const last = row('last');
  const reader = {
    history: { current: () => true },
    async read(item, cutoff) {
      const finish = now + (item === last ? 2900 : 3000);
      now = Math.min(finish, cutoff);
      return item === last && finish <= cutoff ? { item } : { failed: true, item: null };
    },
  };
  const results = await verifyPage(reader, [row('stalled'), row('stalled'), last], 8000);
  assert.ok(results.get(last)?.item === last);
  assert.ok(now <= 8000);
});
