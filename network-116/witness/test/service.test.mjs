import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { parseWitnessRequest } from '../../core/witness.mjs';
import { createWitness } from '../service.mjs';
import { openStore } from '../store.mjs';

const token = () => randomBytes(16).toString('base64url');
const node = 'http://127.0.0.1:9';

async function until(predicate) {
  const deadline = performance.now() + 4500;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'local check did not complete');
    await wait(10);
  }
}

async function endpoint(seen) {
  const site = { attempts: 0, answer: () => null };
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const input = parseWitnessRequest(req.url, JSON.parse(Buffer.concat(parts).toString()));
      assert.ok(req.method === 'POST' && req.url === '/v7/head');
      assert.ok(input.witness === node && input.stamp === site.stamp && !seen.has(input.nonce));
      seen.add(input.nonce);
      site.attempts++;
      const head = await site.answer(input);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ stamp: input.stamp, nonce: input.nonce, head }));
    } catch {
      res.writeHead(503);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  site.origin = 'http://127.0.0.1:' + server.address().port;
  site.close = () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  return site;
}

async function setup(t) {
  const space = mkdtempDisposableSync(join(tmpdir(), 'ew-live-'));
  const seen = new Set();
  const left = await endpoint(seen);
  const right = await endpoint(seen);
  const options = { path: join(space.path, 'test.sqlite'), node, a: left.origin, b: right.origin };
  const { owner, privateKey } = createOwner();
  const key = { pair: pairId(options.a, options.b), owner, id: 'fixture' };
  let store = openStore({ ...options, mode: 'create' });
  const { stamp } = store;
  left.stamp = right.stamp = stamp;
  let service = createWitness(store);
  t.after(async () => {
    await service.close();
    store.close();
    await Promise.all([left.close(), right.close()]);
    space.remove();
  });
  async function restart() {
    await service.close();
    store.close();
    store = openStore({ ...options, mode: 'existing' });
    assert.ok(store.stamp === stamp);
    service = createWitness(store);
  }
  function head(version, text = 'sample') {
    const body = text === null ? { action: 'withdraw' } : {
      action: 'publish', text, keywords: [], expiresAt: null, audience: 'public', contact: false,
    };
    return toHead(signPost({ ...key, version, ...body }, privateKey));
  }
  async function call(action, data = key) {
    const nonce = token();
    const reply = await service.handle('/v7/' + action, { nonce, stamp, ...data });
    assert.ok(reply.stamp === stamp && reply.nonce === nonce);
    if (action === 'observe') assert.equal(reply.ok, true);
    else return reply.head;
  }
  return { left, right, call, key, head, restart, current: () => store.check(key) };
}

test('first historical refresh reads both live sites in parallel and preserves a partial veto', async t => {
  const { left, right, call, key, head, restart } = await setup(t);
  const original = head(1);
  const gate = Promise.withResolvers();
  left.answer = right.answer = () => gate.promise;
  const reading = call('refresh');
  await until(() => left.attempts && right.attempts);
  assert.ok(await call('check') === null);
  gate.resolve(original);
  assert.ok((await reading)?.signature === original.signature);
  assert.ok(left.attempts === 1 && right.attempts === 1);
  await restart();
  assert.ok((await call('check'))?.signature === original.signature);
  await assert.rejects(call('check', { ...key, stamp: token() }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('check', { ...key, pair: pairId(node, left.origin) }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('observe', { head: { ...original, version: 2 } }), { code: 'INVALID_INPUT' });
  left.answer = right.answer = () => { throw new Error(); };
  await assert.rejects(call('refresh'), { code: 'UNAVAILABLE' });
  assert.ok((await call('check'))?.signature === original.signature);
  left.answer = () => head(2);
  await assert.rejects(call('refresh'), { code: 'UNAVAILABLE' });
  assert.ok(await call('check') === null);
});

test('a late double read cannot undo an observation, and automatic checks wait for propagation', async t => {
  const { left, right, call, head, current } = await setup(t);
  const old = head(1);
  const next = head(2);
  const gate = Promise.withResolvers();
  left.answer = right.answer = () => gate.promise;
  const prior = call('refresh');
  await until(() => left.attempts && right.attempts);
  await call('observe', { head: next });
  left.answer = () => next;
  right.answer = () => old;
  gate.resolve(old);
  assert.ok(await prior === null);
  await until(() => left.attempts >= 2 && right.attempts >= 2);
  assert.ok(await call('check') === null);
  right.answer = () => next;
  await until(() => current()?.signature === next.signature);
  await call('observe', { head: head(2, 'other') });
  assert.ok(await call('check') === null);
  assert.ok(await call('refresh') === null);
  await call('observe', { head: head(1, null) });
  left.answer = right.answer = () => head(3);
  assert.ok(await call('refresh') === null);
});

test('pending evidence survives restart and a later live negative suspends display', async t => {
  const { left, right, call, head, restart, current } = await setup(t);
  const original = head(1);
  await call('observe', { head: original });
  await restart();
  assert.ok(await call('check') === null);
  left.answer = right.answer = () => original;
  await until(() => current()?.signature === original.signature);
  left.answer = () => null;
  assert.ok(await call('refresh') === null);
  assert.ok(await call('check') === null);
});

test('manual refresh saturation leaves independent observation and check paths', async t => {
  const { left, right, call, head } = await setup(t);
  const gate = Promise.withResolvers();
  left.answer = right.answer = () => gate.promise;
  const requests = Array.from({ length: 16 }, () => call('refresh'));
  await assert.rejects(call('refresh'), { code: 'CAPACITY' });
  await call('observe', { head: head(1, null) });
  assert.ok(await call('check') === null);
  gate.resolve(head(1));
  assert.ok((await Promise.all(requests)).every(value => value === null));
  assert.ok(left.attempts === 16 && right.attempts === 16);
});

test('a full automatic queue keeps the new floor and never evicts another pending job', async t => {
  const { key, call, head, current, left, right } = await setup(t);
  const prior = head(1);
  left.answer = right.answer = () => prior;
  assert.ok((await call('refresh'))?.signature === prior.signature);
  const signer = createOwner();
  function publication(n) {
    return toHead(signPost({
      action: 'publish', owner: signer.owner, pair: key.pair, id: String(n), version: 1,
      text: 'fixture', keywords: [], audience: 'public', expiresAt: null, contact: false,
    }, signer.privateKey));
  }
  // Stay in the same event-loop turn to fill the actual queue before its
  // first scheduled HTTP check. The independent HTTP budgets are tested in
  // server.test.mjs. The service and store have no test capacity override.
  for (let n = 0; n < 1024; n++) await call('observe', { head: publication(n) });
  const next = head(2);
  await assert.rejects(call('observe', { head: next }), { code: 'CAPACITY' });
  assert.ok(current() === null);
  const stop = toHead(signPost({
    action: 'withdraw', owner: signer.owner, pair: key.pair, id: '0', version: 2,
  }, signer.privateKey));
  await call('observe', { head: stop });
  await call('observe', { head: next });
  await call('observe', { head: next });
  await assert.rejects(call('observe', { head: publication(1024) }), { code: 'CAPACITY' });
});
