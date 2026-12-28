import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOwner, signPost } from '../../../core/index.mjs';
import { boundedCalls, callWithDeadline, createFinder, withDeadline } from '../index.mjs';

const node = 'http://127.0.0.1:53110';
const query = { terms: ['sample'] };
const page = (records = [], cursor = null) => ({ scope: 'local', records, cursor });
const active = record => ({ scope: 'local', status: 'active', record });

function sample() {
  const { owner, privateKey } = createOwner();
  return signPost({
    action: 'publish', owner, id: 'entry', version: 1, audience: 'public',
    contact: false, text: 'sample', keywords: [], expiresAt: null,
  }, privateKey);
}

test('only registered actions see a deadline and ordinary adapters retain this and one input', () => {
  const input = Object.freeze({ terms: ['sample'] });
  const channel = {
    node,
    search(value) {
      assert.equal(this, channel);
      assert.equal(arguments.length, 1);
      assert.equal(value, input);
      return 'legacy';
    },
    meshSearch: withDeadline((value, cutoff) => {
      assert.equal(value, input);
      return cutoff;
    }),
  };
  assert.equal(callWithDeadline(channel, 'search', input, 42), 'legacy');
  assert.equal(callWithDeadline(channel, 'meshSearch', input, 42), 42);
  assert.equal(channel.meshSearch(input), Infinity);
  assert.deepEqual(Object.keys(input), ['terms']);
});

test('nested guards spend the same deadline, only search can use eight seconds', async t => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const received = [];
  const transport = {
    meshSearch: withDeadline((input, cutoff) => {
      received.push([input, now, cutoff]);
      return page();
    }),
  };
  const guard = withDeadline((input, cutoff) => {
    now += 600;
    return callWithDeadline(transport, 'meshSearch', input, cutoff);
  });
  const channel = { node, meshSearch: guard };
  const call = boundedCalls(channel, node);
  assert.deepEqual(await call('meshSearch', query, Infinity), page());
  assert.deepEqual(await call('meshSearch', query, 2000), page());
  assert.equal(await call('meshSearch', query, now), null);
  assert.deepEqual(received, [[query, 700, 8100], [query, 1300, 2000]]);
  for (const method of ['read', 'readBatch', 'check', 'submit']) {
    channel[method] = withDeadline((_, cutoff) => cutoff);
    assert.equal(await call(method, {}, Infinity), 4300);
    assert.equal(await call(method, {}, 1800), 1800);
  }
});

test('a slow first page shares the final two seconds with checks and automatic continuation', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const record = sample();
  const seen = [];
  const finder = createFinder({ channel: {
    node,
    search: withDeadline(({ cursor }, cutoff) => {
      seen.push(['search', now, cutoff]);
      if (cursor) {
        now = 8000;
        return page();
      }
      now = 6000;
      return page([record], 'next');
    }),
    read: withDeadline((_, cutoff) => {
      seen.push(['read', now, cutoff]);
      now = 6200;
      return active(record);
    }),
  } });
  const result = await finder.find(query);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.records, [record]);
  assert.deepEqual(seen, [
    ['search', 0, 8000], ['read', 6000, 8000], ['search', 6200, 8000],
  ]);
});

test('automatic pages cap at three seconds, a new explicit cursor call gets a fresh budget', async t => {
  let now = 50;
  t.mock.method(performance, 'now', () => now);
  const calls = [];
  const finder = createFinder({ channel: {
    node,
    search: withDeadline(({ cursor }, cutoff) => {
      calls.push([cursor, cutoff]);
      now += 250;
      return page([], calls.length <= 3 ? String(calls.length) : null);
    }),
    read: () => assert.fail('unexpected read'),
  } });
  const first = await finder.find(query);
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor, '3');
  const next = await finder.find({ ...query, cursor: first.cursor });
  assert.equal(next.status, 'empty');
  assert.deepEqual(calls, [[undefined, 8050], ['1', 3300], ['2', 3550], ['3', 8800]]);
});

test('a three-second automatic timeout keeps prior hits and does not wait for the late page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const record = sample();
  const late = Promise.withResolvers();
  let searches = 0;
  let reads = 0;
  const client = createFinder({ channel: {
    node,
    search() { return ++searches === 1 ? page([record], 'next') : late.promise; },
    read() { reads++; return active(record); },
  } });
  const waiting = client.find(query);
  await nextTurn();
  assert.equal(searches, 2);
  now = 3000;
  t.mock.timers.tick(3000);
  const result = await waiting;
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.records, [record]);
  late.resolve(page([sample()], 'more'));
  await nextTurn();
  assert.equal(reads, 1);
  assert.equal(searches, 2);
  assert.deepEqual(result.records, [record]);
});

test('expired scheduling and late replies cannot start new reads or report a spurious refusal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let reads = 0;
  const late = Promise.withResolvers();
  const codes = [];
  const call = boundedCalls({ node, read() { reads++; return late.promise; } }, node);
  const skipped = call('read', {}, 200);
  now = 201;
  assert.equal(await skipped, null);
  assert.equal(reads, 0);
  const started = call('read', {}, 8000, code => codes.push(code));
  await nextTurn();
  now += 3000;
  t.mock.timers.tick(3000);
  assert.equal(await started, null);
  late.reject(Object.assign(new Error(), { code: 'CAPACITY' }));
  await nextTurn();
  assert.equal(reads, 1);
  assert.deepEqual(codes, []);
});
