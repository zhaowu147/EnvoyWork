import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost, verifyPost } from '../../core/index.mjs';
import { startSync } from '../index.mjs';

const epoch = 'first_generation_116';
const replacement = 'next_generation_116';
const local = 'http://127.0.0.1:1';

async function until(condition, limit = 5000) {
  const end = performance.now() + limit;
  while (!condition()) {
    assert.ok(performance.now() < end, 'synchronizer did not reach expected state');
    await sleep(10);
  }
}

function page({ lane, after }, items = [], more = false, generation = epoch) {
  return { lane, epoch: generation, next: after + items.length, more, items };
}

async function fixture(t) {
  const requests = [];
  const calls = [];
  const progress = { withdraw: { epoch: null, after: 0 }, state: { epoch: null, after: 0 } };
  const directory = {
    progress: lane => ({ ...progress[lane] }),
    merge({ record }) {
      calls.push(verifyPost(record).id);
    },
    checkpoint({ lane, ...value }) {
      progress[lane] = value;
    },
  };
  const fixture = { requests, calls, progress, directory, answer: input => page(input) };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ input, method: req.method, url: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    const output = fixture.answer(input, res);
    if (output !== undefined) res.end(JSON.stringify(output));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const peer = 'http://127.0.0.1:' + server.address().port;
  const pair = pairId(local, peer);
  const { owner, privateKey } = createOwner();
  fixture.item = (id, action = 'publish') => {
    const body = action === 'publish'
      ? { owner, id, pair, action, version: 1, text: '京都民宿', keywords: ['民泊運営'],
          expiresAt: null, audience: 'public', contact: false }
      : { owner, id, pair, action, version: 2 };
    return { record: signPost(body, privateKey) };
  };
  fixture.start = () => {
    fixture.worker = startSync({ directory, origin: local, peer });
    return fixture.worker;
  };
  t.after(async () => {
    await fixture.worker?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return fixture;
}

test('only explicit canonical peers and a single worker per directory', async t => {
  const f = await fixture(t);
  for (const peer of [local, 'http://example.org', 'https://user@a.example',
    'https://node.example/', 'https://node.example?q=x', 'file:///tmp']) {
    assert.throws(() => startSync({ directory: f.directory, origin: local, peer }),
      { code: 'INVALID_INPUT' });
  }
  const worker = f.start();
  assert.throws(() => f.start(), { code: 'BUSY' });
  await until(() => worker.status().batches === 2);
  await Promise.all([worker.stop(), worker.stop()]);
  assert.equal(worker.status().state, 'stopped');
  assert.deepEqual(f.requests.map(r => r.input.lane), ['withdraw', 'state']);
  await f.start().stop();
});

test('drains withdrawals, rechecks before each state batch, resumes saved positions', async t => {
  const f = await fixture(t);
  const withdrawn = [f.item('w1', 'withdraw'), f.item('w2', 'withdraw')];
  const ordinary = [f.item('s1'), f.item('s2')];
  f.answer = input => {
    const items = input.lane === 'withdraw' ? withdrawn : ordinary;
    return page(input, items.slice(input.after, input.after + 1), input.after === 0);
  };
  const first = f.start();
  await until(() => first.status().items === 4);
  await first.stop();
  assert.deepEqual(f.calls, ['w1', 'w2', 's1', 's2']);
  assert.deepEqual(f.requests.slice(0, 5).map(r => r.input.lane),
    ['withdraw', 'withdraw', 'state', 'withdraw', 'state']);
  for (const { method, url, headers, input } of f.requests) {
    assert.equal(method, 'POST');
    assert.equal(url, '/v3/changes');
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(input).sort(), ['after', 'lane', 'limit']);
    assert.equal(input.limit, 32);
  }
  assert.deepEqual(Object.keys(first.status()).sort(),
    ['batches', 'failures', 'items', 'requests', 'resets', 'state']);
  f.requests.length = 0;
  const second = f.start();
  await until(() => second.status().batches >= 2);
  await second.stop();
  assert.deepEqual(f.requests.slice(0, 2).map(r => r.input.after), [2, 2]);
  assert.equal(f.calls.length, 4);
});

test('merge and checkpoint failures leave the entire batch replayable; state never blocks withdrawals', async t => {
  const f = await fixture(t);
  const items = [f.item('one'), f.item('two')];
  const tombstone = f.item('gone', 'withdraw');
  let attempts = 0;
  let failCheckpoint = true;
  const save = f.directory.checkpoint;
  f.directory.checkpoint = value => {
    if (value.lane === 'state' && failCheckpoint) {
      failCheckpoint = false;
      throw new Error('synthetic-local-failure');
    }
    save(value);
  };
  const merge = f.directory.merge;
  f.directory.merge = item => {
    if (item.record.body.id === 'two' && !attempts++) throw new Error('CAPACITY');
    merge(item);
  };
  f.answer = input => {
    if (input.lane === 'withdraw') return page(input, attempts && !input.after ? [tombstone] : []);
    return page(input, items.slice(input.after));
  };
  const worker = f.start();
  await until(() => worker.status().failures === 2);
  assert.equal(f.progress.state.after, 0);
  assert.equal(f.progress.withdraw.after, 1);
  await until(() => f.progress.state.after === 2);
  await worker.stop();
  assert.deepEqual(f.calls, ['one', 'gone', 'one', 'two', 'one', 'two']);
  assert.equal(worker.status().items, 3);
  assert.ok(!JSON.stringify(worker.status()).includes('synthetic'));
});

test('replacement during state request requires a fresh withdrawal pass and zero-based checkpoints', async t => {
  const f = await fixture(t);
  f.progress.withdraw = { epoch, after: 41 };
  f.progress.state = { epoch, after: 23 };
  let switched = false;
  const saved = [];
  const checkpoint = f.directory.checkpoint;
  f.directory.checkpoint = value => {
    checkpoint(value);
    saved.push(value);
  };
  f.answer = input => {
    if (input.lane === 'state') switched = true;
    if (!switched) return page(input);
    const changed = input.lane === 'state' ? f.item('reloaded') : f.item('withdrawn', 'withdraw');
    return page(input, input.after ? [] : [changed], false, replacement);
  };
  const worker = f.start();
  await until(() => f.progress.state.epoch === replacement && f.progress.state.after === 1);
  await worker.stop();
  assert.deepEqual(f.calls, ['withdrawn', 'reloaded']);
  assert.deepEqual(saved.map(({ lane, after }) => [lane, after]), [
    ['withdraw', 0], ['withdraw', 1], ['state', 0], ['state', 1],
  ]);
  assert.equal(worker.status().resets, 2);
});

test('bad envelopes, wrong groups, duplicate keys and HTTP failures never advance progress', async t => {
  const bad = [
    (input, res) => { res.writeHead(307, { Location: '/not-a-peer' }); res.end(); },
    (input, res) => { res.writeHead(503); res.end(); },
    (input, res) => { res.writeHead(200, { 'Content-Encoding': 'gzip' }); res.end('{}'); },
    (input, res) => { res.writeHead(200, { 'Content-Length': 65537 }); res.end(); },
    (input, res) => { res.write(Buffer.alloc(65536)); res.end('x'); },
    (input, res) => { res.end(Buffer.from([0xff])); },
    (input, res) => { res.end(JSON.stringify(page(input)).replace('{', '{"ne\\u0078t":0,')); },
    (input, res) => { res.end(JSON.stringify(page(input)).replace('"next":0', '"next":0e0')); },
    input => ({ ...page(input), next: 5 }),
    input => ({ ...page(input), extra: true }),
    input => ({ ...page(input), epoch: 'invalid' }),
    input => ({ ...page(input), lane: 'state' }),
    input => page(input, [], true),
    (input, res, f) => page(input, [f.item('wrong-lane')]),
    (input, res, f) => page(input, Array(33).fill(f.item('too-many', 'withdraw'))),
    (input, res, f) => {
      const item = f.item('foreign', 'withdraw');
      item.record.body.pair = 'foreign';
      return page(input, [item]);
    },
  ];
  // Run independent loopback fixtures together to avoid serializing retry delays.
  await Promise.all(bad.map(async send => {
    const f = await fixture(t);
    f.answer = (input, res) => send(input, res, f);
    const worker = f.start();
    await until(() => worker.status().failures > 0);
    await worker.stop();
    assert.deepEqual(f.calls, []);
    assert.ok(f.requests.every(r => r.url === '/v3/changes' && r.input.lane === 'withdraw'));
    assert.deepEqual(f.progress.withdraw, { epoch: null, after: 0 });
  }));
});

test('a stalled response has an absolute deadline and later retries recover', async t => {
  const f = await fixture(t);
  f.answer = (input, res) => {
    if (f.requests.length === 1) {
      res.write('{');
      return;
    }
    return page(input);
  };
  const worker = f.start();
  await until(() => worker.status().batches >= 2);
  await worker.stop();
  assert.equal(worker.status().failures, 1);
  assert.deepEqual(f.requests.slice(0, 3).map(r => r.input.lane), ['withdraw', 'withdraw', 'state']);
});

test('stop aborts an incomplete response and prevents late writes', async t => {
  const f = await fixture(t);
  let inflight;
  f.answer = (_input, res) => {
    inflight = res;
    res.write('{');
  };
  const worker = f.start();
  await until(() => inflight);
  await worker.stop();
  assert.equal(worker.status().failures, 0);
  assert.equal(worker.status().batches, 0);
  assert.equal(worker.status().state, 'stopped');
  await until(() => inflight.destroyed);
  assert.equal(f.requests.length, 1);
});

test('interruption between merges never checkpoints a partial batch', async t => {
  const f = await fixture(t);
  const items = Array.from({ length: 16 }, (_, i) => f.item('many-' + i));
  f.answer = input => page(input, input.lane === 'state' ? items : []);
  const merge = f.directory.merge;
  f.directory.merge = item => {
    merge(item);
    if (f.calls.length === 1) setImmediate(() => f.worker.stop());
  };
  f.start();
  await until(() => f.worker.status().state === 'stopped');
  assert.ok(f.calls.length > 0 && f.calls.length < items.length);
  assert.deepEqual(f.progress.state, { epoch: null, after: 0 });
});

test('only a caught-up withdrawal may wait; read both durable cursors again', async t => {
  const f = await fixture(t);
  const worker = f.start();
  await until(() => worker.status().state === 'waiting');
  assert.ok(f.requests.every(r => !Object.hasOwn(r.input, 'wait')));
  // Simulate a checkpoint becoming visible before the next round.
  f.progress.withdraw.after = 7;
  f.progress.state.after = 12;
  await until(() => f.requests.length >= 4);
  await worker.stop();
  assert.deepEqual(f.requests[2].input, { lane: 'withdraw', after: 7, limit: 32, wait: { epoch, state: 12 } });
  assert.deepEqual(f.requests[3].input, { lane: 'state', after: 12, limit: 32 });
});

test('waiting never times out at three seconds and still pulls ordinary changes on an empty return', async t => {
  const f = await fixture(t);
  let waited = false;
  const item = f.item('new');
  f.answer = (input, res) => {
    if (input.wait) {
      const timer = setTimeout(() => {
        waited = true;
        res.end(JSON.stringify(page(input)));
      }, 3050);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    return page(input, input.lane === 'state' && waited && !input.after ? [item] : []);
  };
  const worker = f.start();
  await until(() => f.progress.state.after === 1, 6500);
  await worker.stop();
  assert.equal(worker.status().failures, 0);
  assert.deepEqual(f.calls, ['new']);
  assert.equal(f.requests.length, 4);
});

test('a waiting socket is cancelled by stop with unchanged checkpoints', async t => {
  const f = await fixture(t);
  let pending;
  f.answer = (input, res) => {
    if (!input.wait) return page(input);
    pending = res;
  };
  const worker = f.start();
  await until(() => pending);
  const before = structuredClone(f.progress);
  await worker.stop();
  await until(() => pending.destroyed);
  assert.equal(worker.status().failures, 0);
  assert.deepEqual(f.progress, before);
  assert.equal(f.requests.length, 3);
});

test('protected merges wait in order and replay the full batch after asynchronous rejection', async t => {
  const f = await fixture(t);
  const items = [f.item('first', 'withdraw'), f.item('second', 'withdraw')];
  f.answer = input => page(input, input.lane === 'withdraw' ? items.slice(input.after) : []);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const merge = f.directory.merge;
  f.directory.merge = async item => {
    merge(item);
    if (f.calls.length === 1) await first.promise;
    if (f.calls.length === 2) await second.promise;
  };
  const worker = f.start();
  try {
    await until(() => f.calls.length > 0);
    assert.deepEqual(f.calls, ['first']);
    first.resolve();
    await until(() => f.calls.length === 2);
    assert.equal(worker.status().items, 0);
    assert.equal(worker.status().batches, 0);
    assert.deepEqual(f.progress.withdraw, { epoch: null, after: 0 });
    second.reject(new Error('synthetic rejection'));
    await until(() => worker.status().failures === 1);
    assert.equal(worker.status().items, 0);
    assert.equal(worker.status().batches, 0);
    assert.deepEqual(f.progress.withdraw, { epoch: null, after: 0 });
    await until(() => f.progress.withdraw.after === 2);
    await worker.stop();
    assert.deepEqual(f.calls, ['first', 'second', 'first', 'second']);
    assert.deepEqual(f.requests.slice(0, 2).map(r => r.input.after), [0, 0]);
    assert.equal(worker.status().items, 2);
  } finally {
    first.resolve();
    second.resolve();
  }
});

test('stop drains the active protected merge without starting another or saving progress', async t => {
  const f = await fixture(t);
  const items = [f.item('active', 'withdraw'), f.item('later', 'withdraw')];
  f.answer = input => page(input, items);
  const pending = Promise.withResolvers();
  const merge = f.directory.merge;
  f.directory.merge = async item => {
    merge(item);
    await pending.promise;
  };
  const worker = f.start();
  try {
    await until(() => f.calls.length > 0);
    let stopped = false;
    const done = worker.stop().then(() => { stopped = true; });
    await sleep(10);
    assert.equal(stopped, false);
    pending.resolve();
    await done;
    assert.deepEqual(f.calls, ['active']);
    assert.deepEqual(f.progress.withdraw, { epoch: null, after: 0 });
    assert.equal(f.requests.length, 1);
    assert.equal(worker.status().items, 0);
    assert.equal(worker.status().batches, 0);
    assert.equal(worker.status().state, 'stopped');
  } finally {
    pending.resolve();
  }
});
