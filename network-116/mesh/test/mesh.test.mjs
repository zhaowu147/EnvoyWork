import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pairId } from '../../core/index.mjs';
import { startMesh } from '../index.mjs';
import { epoch, feed, indexFixture, item, local, peer, server, until } from './helpers.mjs';

test('only explicit canonical origins, no implicit peer fetch, one receiver per index', async () => {
  const index = indexFixture();
  const directory = feed();
  for (const neighbors of [[local], [peer, peer], ['http://remote.test'], ['https://a.test/'],
    ['https://test@a.test'], ['https://a.test:443'], Array.from({ length: 9 }, (_, i) => 'https://a' + i + '.test')]) {
    assert.throws(() => startMesh({ index, origin: local, neighbors }), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => startMesh({ index, origin: local, peer: local, directory }), { code: 'INVALID_INPUT' });
  const single = startMesh({ index, directory, origin: local, neighbors: [] });
  assert.equal(single.stats().sources, 0);
  assert.throws(() => startMesh({ index, origin: local }), { code: 'BUSY' });
  await Promise.all([single.stop(), single.stop()]);
  assert.equal(directory.calls.length, 0);
  directory.state.push(item('published'));
  const paired = startMesh({ index, directory, origin: local, peer });
  try {
    await until(() => index.merges.length === 1);
    assert.equal(paired.stats().requests, 0);
    assert.equal(index.progress(local, 'state').after, 1);
  } finally { await paired.stop(); }
});

test('local source verifies the original pair, a single-site post never advances the checkpoint', async () => {
  const directory = feed();
  const index = indexFixture();
  directory.state.push(item('wrong', 'publish', pairId(peer, 'http://127.0.0.1:3')));
  const worker = startMesh({ index, directory, origin: local, peer });
  try {
    await until(() => worker.stats().failures > 0);
    directory.state[0] = item('unpaired', 'publish', null);
    directory.withdraw.push(item('removed', 'withdraw'));
    await until(() => worker.stats().failures > 1 && index.merges.length > 0);
    assert.equal(index.progress(local, 'state').after, 0);
    assert.equal(index.progress(local, 'withdraw').after, 1);
    assert.equal(index.merges.length, 1);
  } finally { await worker.stop(); }
});

test('multiple batches prioritize withdrawals, use independent cursors and never follow card introductions', async t => {
  const other = await server(t);
  const f = await server(t);
  f.hints = [other.node];
  for (let i = 0; i < 33; i++) f.source.withdraw.push(item('gone' + i, 'withdraw'));
  for (let i = 0; i < 34; i++) f.source.state.push(item('live' + i));
  // An immediate wait response can put the next state request on the wire
  // before stop(). Drain that connection on the recording side as well.
  let waitingSocket;
  f.answer = (input, res) => {
    if (input.wait) waitingSocket ??= res.socket;
    return f.source.changes(input);
  };
  const worker = f.start();
  await until(() => f.index.progress(f.node, 'state').after === 34);
  const order = f.source.calls.map(({ lane }) => lane);
  assert.deepEqual(order.slice(0, 5), ['withdraw', 'withdraw', 'state', 'withdraw', 'state']);
  assert.equal(f.index.merges.length, 67);
  assert.equal(f.index.progress(f.node, 'withdraw').after, 33);
  assert.equal(other.gets + other.unexpected + other.source.calls.length, 0);
  assert.ok(f.source.calls.every(p => p.limit === 32 && Object.keys(p).length === 3));
  const writes = f.index.writes.length;
  await until(() => f.source.calls.some(p => p.wait));
  assert.equal(f.index.writes.length, writes);
  await worker.stop();
  assert.equal(worker.stats().state, 'stopped');
  assert.ok(!JSON.stringify(worker.stats()).includes(f.node));
  await until(() => waitingSocket.closed);
  f.source.calls.length = 0;
  const second = f.start();
  await until(() => second.stats().batches >= 2);
  assert.deepEqual(f.source.calls.slice(0, 2).map(p => p.lane), ['withdraw', 'state']);
  assert.deepEqual(f.source.calls.slice(0, 2).map(p => p.after), [33, 34]);
  assert.equal(f.index.writes.length, writes);
});

test('failed batch or checkpoint is replayed and cannot suppress later withdrawal', async t => {
  const f = await server(t);
  f.source.state.push(item('one'), item('two'));
  const write = f.index.checkpoint.bind(f.index);
  let fail = true;
  f.index.checkpoint = (node, value) => {
    if (fail && value.lane === 'state') throw new Error('local storage unavailable');
    write(node, value);
  };
  const worker = f.start();
  await until(() => worker.stats().failures >= 1);
  assert.equal(f.index.progress(f.node, 'state').after, 0);
  f.source.withdraw.push(item('removed', 'withdraw'));
  await until(() => f.index.progress(f.node, 'withdraw').after === 1);
  fail = false;
  await until(() => f.index.progress(f.node, 'state').after === 2);
  assert.ok(f.index.merges.length >= 5);
  assert.equal(worker.stats().items, 3);
});

test('a changed database generation resets both cursors, never trusting a suffix from the old generation', async t => {
  const f = await server(t);
  f.source.state.push(item('a'));
  f.source.withdraw.push(item('w', 'withdraw'));
  f.start();
  await until(() => f.index.progress(f.node, 'state').after === 1);
  f.source.epoch = epoch();
  f.source.state = [item('b'), item('c')];
  f.source.withdraw = [item('x', 'withdraw')];
  await until(() => f.index.progress(f.node, 'state').after === 2);
  assert.deepEqual(f.index.merges.map(v => v.record.body.action),
    ['withdraw', 'publish', 'withdraw', 'publish', 'publish']);
  assert.ok(f.source.calls.some(p => p.lane === 'withdraw' && p.after === 1));
  assert.equal(f.index.writes.filter(w => w.after === 0).length, 2);
});

test('restart retains the identity pin and rejects a new signing key before requesting changes', async t => {
  const f = await server(t);
  const first = f.start();
  await until(() => first.stats().batches >= 2);
  await first.stop();
  f.rotate();
  f.source.epoch = epoch();
  f.source.calls.length = 0;
  const worker = f.start();
  await until(() => worker.stats().failures > 0);
  assert.equal(f.source.calls.length, 0);
  assert.equal(f.index.writes.length, 2);
});

test('one unavailable source does not block the next, and a failed neighbor backs off', async t => {
  const down = await server(t);
  const good = await server(t);
  down.describe = res => { res.writeHead(503).end(); };
  good.source.state.push(item('live'));
  const worker = good.start({ neighbors: [down.node, good.node] });
  await until(() => worker.stats().failures > 1 && worker.stats().items === 1);
  await sleep(80);
  assert.equal(down.gets, 2);
  assert.equal(worker.stats().retrying, 1);
  assert.equal(good.index.progress(good.node, 'state').after, 1);
  assert.equal(good.index.progress(down.node, 'state').after, 0);
});

test('a six-second peer ignores Prefer and an expired card is refreshed before state on the same link', async t => {
  const f = await server(t);
  const calls = [];
  const sockets = new Set();
  let timer, started, elapsed;
  t.after(() => clearTimeout(timer));
  function observe(res, kind) {
    calls.push([kind, res.req.headersDistinct.prefer]);
    sockets.add(res.socket);
  }
  f.describe = res => {
    observe(res, 'card');
    return f.info(f.gets === 1 ? 3000 : 300_000);
  };
  f.answer = (input, res) => {
    observe(res, input.lane);
    const page = f.source.changes(input);
    if (!input.wait) return page;
    if (started) return;
    started = performance.now();
    timer = setTimeout(() => {
      elapsed = performance.now() - started;
      res.end(JSON.stringify(page));
    }, 6000);
  };
  const worker = f.start();
  await until(() => worker.stats().batches >= 4, 8500);
  await worker.stop();
  assert.ok(elapsed >= 5900);
  assert.equal(worker.stats().failures, 0);
  assert.deepEqual(calls.slice(0, 6), [
    ['card', undefined], ['withdraw', undefined], ['state', undefined],
    ['withdraw', ['wait=30']], ['card', undefined], ['state', undefined],
  ]);
  assert.equal(sockets.size, 1);
  assert.equal(f.index.writes.length, 2);
  t.diagnostic('legacy peer replied after ' + elapsed.toFixed(1) + ' ms');
});

test('one partial merge replays from the original position and does not acknowledge the failed page', async t => {
  const f = await server(t);
  f.source.state.push(item('partial'), item('next'));
  let failed = false;
  const applied = new Set();
  f.index.merge = value => {
    if (applied.size === 1 && !failed) {
      failed = true;
      throw new Error('capacity');
    }
    applied.add(value.record.body.id);
  };
  const worker = f.start();
  await until(() => failed);
  assert.equal(f.index.progress(f.node, 'state').after, 0);
  assert.equal(worker.stats().items, 0);
  await until(() => worker.stats().items === 2);
  assert.deepEqual(f.source.calls.filter(c => c.lane === 'state').slice(0, 2).map(c => c.after), [0, 0]);
  assert.equal(applied.size, 2);
});

test('eight remote sources and the local group each have one pull, and all waiting jobs stop together', async t => {
  const routes = await Promise.all(Array.from({ length: 8 }, () => server(t)));
  let waiting = 0;
  const directory = feed();
  const index = indexFixture();
  directory.state.push(item('local'));
  for (const [i, f] of routes.entries()) {
    f.source.state.push(item('from' + i));
    f.answer = input => {
      const page = f.source.changes(input);
      if (input.wait) waiting++;
      else return page;
    };
  }
  const worker = startMesh({ index, directory, peer, origin: local, neighbors: routes.map(f => f.node) });
  try {
    await until(() => waiting === 8);
    assert.equal(worker.stats().sources, 9);
    assert.equal(worker.stats().items, 9);
    assert.equal(index.writes.length, 18);
    for (const f of routes) assert.equal(index.progress(f.node, 'state').after, 1);
    await sleep(120);
    assert.equal(waiting, 8);
  } finally { await worker.stop(); }
  assert.equal(worker.stats().state, 'stopped');
});
