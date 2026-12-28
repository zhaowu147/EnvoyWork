import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { parseWitnessRequest } from '../witness.mjs';
import {
  observeWitness, readGuarded, readWitness, refreshWitness,
} from '../../transport/witness.mjs';

const { owner, privateKey } = createOwner();
const key = { pair: pairId('https://a.invalid', 'https://b.invalid'), owner, id: 'check' };
const head = toHead(signPost({
  ...key, action: 'publish', version: 1, text: 'synthetic', keywords: [],
  expiresAt: null, audience: 'public', contact: false,
}, privateKey));
const unavailable = { code: 'UNAVAILABLE', message: 'UNAVAILABLE' };
const token = () => randomBytes(16).toString('base64url');
const diagnostics = channel('envoywork.witness');

function reply(res, { nonce, stamp }, value = head) {
  res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ nonce, stamp, head: value }));
}

async function endpoint(t, handler) {
  const seen = [];
  const events = [];
  const trace = event => events.push(event);
  diagnostics.subscribe(trace);
  t.after(() => diagnostics.unsubscribe(trace));
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const part of req) data += part;
    const input = parseWitnessRequest(req.url, JSON.parse(data));
    seen.push({ socket: req.socket, input });
    await handler(res, input, seen.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const pin = { node: 'http://127.0.0.1:' + server.address().port, stamp: token() };
  return { seen, events, pin };
}

test('a dropped reused connection gets a fresh challenge on neither pooled socket', async t => {
  const { seen, events, pin } = await endpoint(t, (res, input, count) => {
    if (count === 3) return res.destroy();
    reply(res, input);
  });
  await Promise.all([readWitness(pin, key), readWitness(pin, key)]);
  const mutable = { ...pin };
  const input = { ...key };
  const result = readWitness(mutable, input);
  mutable.node += '/mutated';
  mutable.stamp = token();
  input.id = 'different';
  assert.ok((await result).signature === head.signature);
  assert.equal(seen.length, 4);
  assert.equal(new Set(seen.slice(0, 3).map(item => item.socket)).size, 2);
  assert.equal(new Set(seen.map(item => item.socket)).size, 3);
  assert.ok(seen.every(row => row.input.stamp === pin.stamp && row.input.id === key.id));
  assert.equal(new Set(seen.map(row => row.input.nonce)).size, 4);
  assert.deepEqual(events.map(row => row.attempt), [1, 1, 1, 2]);
  assert.ok(events[2].reused && !events[3].reused);
  assert.equal(events[2].retry, 'start');
  assert.equal(events[2].firstByteMs, null);
  assert.equal(events[3].outcome, 'ok');
  assert.equal(events[3].status, 200);
  assert.ok(events[3].totalMs >= events[2].elapsedMs + events[3].elapsedMs);
  for (const event of events) {
    assert.ok(Object.isFrozen(event));
    const { operation, attempt, reused, outcome, status, retry, ...times } = event;
    assert.deepEqual(Object.keys(times).sort(), [
      'connectMs', 'elapsedMs', 'firstByteMs', 'headersMs', 'sentMs', 'socketMs', 'tlsMs', 'totalMs',
    ]);
    assert.ok(Object.values(times).every(value => value === null || Number.isFinite(value) && value >= 0));
    assert.equal(operation, 'check');
    assert.equal(typeof reused, 'boolean');
    assert.ok(['none', 'start'].includes(retry) && [1, 2].includes(attempt));
    assert.ok(['ok', 'ECONNRESET', 'EPIPE'].includes(outcome) && [200, null].includes(status));
  }
});

test('no check is sent outside its absolute budget; short budgets do not trigger recovery', async t => {
  const { pin, seen, events } = await endpoint(t, (res, input, count) => {
    if (count === 1) res.destroy();
    if (count === 3) reply(res, input, null);
  });
  for (const deadline of [performance.now() - 1, 0, -Infinity, NaN, '3000', null]) {
    await assert.rejects(readWitness(pin, key, deadline), unavailable);
  }
  assert.equal(seen.length, 0);
  assert.ok(events.every(row => row.attempt === 0 && row.socketMs === null));
  await assert.rejects(readWitness(pin, key, performance.now() + 400), unavailable);
  assert.equal(events.at(-1).retry, 'budget');
  await assert.rejects(readWitness(pin, key, performance.now() + 150), unavailable);
  assert.equal(events.at(-1).outcome, 'timeout');
  assert.equal(events.at(-1).retry, 'budget');
  assert.equal(await readWitness(pin, key), null);
  assert.equal(seen.length, 3);
});

test('a second reset, a replay, and a rejected or partial response cannot start another attempt', async t => {
  let first;
  const { pin, seen, events } = await endpoint(t, (res, input, count) => {
    if (count <= 2) return res.destroy();
    if (count === 3) {
      first = input;
      return res.destroy();
    }
    if (count === 4) return reply(res, first);
    if (count === 5) return res.writeHead(429).end();
    if (count === 6) return res.writeHead(503).end();
    if (count === 7) return res.socket.end('HTTP/1.1 20');
    if (count === 8) return res.socket.end('HTTP/1.1 103 Early Hints\r\n\r\n');
    return reply(res, { ...input, stamp: token() });
  });
  for (const total of [2, 4, 5, 6, 7, 8, 9]) {
    await assert.rejects(readWitness(pin, key), unavailable);
    assert.equal(seen.length, total);
    assert.equal(events.at(-1).retry, 'none');
  }
  assert.equal(events[3].outcome, 'invalidResponse');
  assert.equal(events[4].status, 429);
  assert.equal(events[5].status, 503);
  assert.ok(events[6].firstByteMs !== null && events[6].headersMs === null);
});

test('observation, original read and refresh never replay an interrupted request', async t => {
  const { pin, seen, events } = await endpoint(t, res => res.destroy());
  await assert.rejects(observeWitness(pin, head), unavailable);
  await assert.rejects(readGuarded(pin.node, { node: 'https://w.invalid', stamp: pin.stamp }, key), unavailable);
  await assert.rejects(refreshWitness(pin, key), unavailable);
  assert.equal(seen.length, 3);
  assert.deepEqual(events.map(row => row.operation), ['observe', 'head', 'refresh']);
  assert.ok(events.every(row => row.attempt === 1 && row.retry === 'none'));
});

test('a late first reply cannot supply evidence after timeout', { timeout: 6000 }, async t => {
  const late = Promise.withResolvers();
  const { pin, seen, events } = await endpoint(t, async (res, input, count) => {
    if (count === 1) {
      await sleep(1720);
      res.end(JSON.stringify({ nonce: input.nonce, stamp: input.stamp, head }));
      late.resolve();
    } else {
      await late.promise;
      reply(res, input, null);
    }
  });
  assert.equal(await readWitness(pin, key), null);
  assert.ok(seen.length === 2 && seen[0].socket.destroyed);
  assert.deepEqual(events.map(row => row.outcome), ['timeout', 'empty']);
  assert.equal(events[1].retry, 'none');
});

test('one shared deadline bounds two stalled sockets; both close and the next check works',
  { timeout: 6500 }, async t => {
    const { pin, events, seen } = await endpoint(t, (res, input, count) => {
      if (count > 2) reply(res, input);
    });
    await assert.rejects(readWitness(pin, key), unavailable);
    assert.deepEqual(events.map(row => row.retry), ['start', 'none']);
    assert.ok(events.every(row => row.outcome === 'timeout'));
    assert.ok(events[1].totalMs >= 2750 && events[1].totalMs < 3400);
    assert.ok((await readWitness(pin, key)).signature === head.signature);
    assert.ok(seen[0].socket.destroyed && seen[1].socket.destroyed);
  });

test('only eight concurrent recoveries enter; refused work never waits in a retry queue', async t => {
  const first = new Set();
  const gate = Promise.withResolvers();
  const { pin, seen, events } = await endpoint(t, async (res, input) => {
    if (!first.has(input.id)) {
      first.add(input.id);
      return res.destroy();
    }
    await gate.promise;
    reply(res, input, null);
  });
  let initial = 0;
  const release = event => {
    if (event.attempt === 1 && ++initial === 12) gate.resolve();
  };
  diagnostics.subscribe(release);
  t.after(() => diagnostics.unsubscribe(release));
  const jobs = Array.from({ length: 12 }, (_, i) => readWitness(pin, { ...key, id: 'item' + i }));
  const results = await Promise.allSettled(jobs);
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value === null).length, 8);
  assert.equal(events.filter(row => row.retry === 'capacity').length, 4);
  assert.equal(seen.length, 20);
  assert.equal(await readWitness(pin, { ...key, id: 'new' }), null);
  assert.equal(seen.length, 22);
});
