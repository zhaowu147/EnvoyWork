import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { parseWitnessRequest, prepareWitnessRequest } from '../witness.mjs';
import {
  observeWitness, readGuarded, readWitness, refreshWitness,
} from '../../transport/witness.mjs';

const token = () => randomBytes(16).toString('base64url');
const a = 'http://127.0.0.2:45011';
const b = 'http://127.0.0.3:45012';
const w = 'http://127.0.0.4:45013';
const author = createOwner();
const key = { pair: pairId(a, b), owner: author.owner, id: 'one' };
const stamp = token();
const challenge = { nonce: token(), stamp };
const request = { ...challenge, ...key };
const unavailable = err => err?.code === 'UNAVAILABLE' && err.message === 'UNAVAILABLE'
  && !err.cause && Object.keys(err).join() === 'code';

function published(changes = {}, signer = author) {
  return toHead(signPost({
    ...key, action: 'publish', version: 1, audience: 'public', text: 'synthetic', keywords: [],
    contact: false, expiresAt: null, owner: signer.owner, ...changes,
  }, signer.privateKey));
}
const head = published();
const withdrawn = toHead(signPost({ ...key, action: 'withdraw', version: 2 }, author.privateKey));

test('strict detached requests preserve author heads including expiry and withdrawal evidence', () => {
  for (const item of [head, withdrawn, published({ expiresAt: 1 })]) {
    const sent = { ...challenge, head: { ...item } };
    const copy = parseWitnessRequest('/v7/observe', sent);
    sent.head.id = 'other';
    assert.ok(same(copy.head, item));
  }
  for (const path of ['/v7/check', '/v7/refresh', '/v7/head']) {
    const input = path === '/v7/head' ? { ...request, witness: w } : request;
    const copy = parseWitnessRequest(path, Object.assign(Object.create(null), input));
    assert.ok(same(copy, input) && copy !== input);
    for (const name of Object.keys(input)) {
      const incomplete = { ...input };
      delete incomplete[name];
      assert.throws(() => parseWitnessRequest(path, incomplete), unavailable);
    }
    assert.throws(() => parseWitnessRequest(path, { ...input, extra: 1 }), unavailable);
  }
});

test('reject cross-action fields, noncanonical binary values, accessors and tampered signatures', () => {
  const malformed = 'A'.repeat(21) + 'B';
  for (const fields of [
    { nonce: malformed }, { stamp: malformed }, { nonce: token() + '=' }, { stamp: 1 },
    { pair: 'A'.repeat(42) + 'B' }, { id: 'a'.repeat(81) }, { owner: key.owner + '=' },
    { id: ' ' }, { witness: w }, { head }, { [Symbol('extra')]: true },
  ]) assert.throws(() => parseWitnessRequest('/v7/check', { ...request, ...fields }), unavailable);
  for (const path of ['/v7/check/', '/v7/check?q', 'check', '/v7/head', '/v7/observe', null]) {
    assert.throws(() => parseWitnessRequest(path, request), unavailable);
  }
  for (const change of [
    { signature: withdrawn.signature }, { pair: pairId(a, w) }, { id: 'other' }, { version: 2 },
    { digest: withdrawn.digest }, { text: 'extra' }, { expiresAt: 1 }, { owner: createOwner().owner },
  ]) {
    assert.throws(() => parseWitnessRequest('/v7/observe', {
      ...challenge, head: { ...head, ...change },
    }), unavailable);
  }
  for (const witness of [w + '/', w + '/v7/', 'http://remote.invalid', 'https://user@host.invalid', a + '#x']) {
    assert.throws(() => parseWitnessRequest('/v7/head', { ...request, witness }), unavailable);
  }
  let effects = 0;
  const trap = { enumerable: true, get() { effects++; return key.id; } };
  const getter = Object.defineProperty({ ...request }, 'id', trap);
  const proxy = new Proxy(request, { ownKeys() { effects++; return []; } });
  for (const item of [getter, proxy, Object.create(request), [], null]) {
    assert.throws(() => parseWitnessRequest('/v7/refresh', item), unavailable);
  }
  assert.equal(effects, 0);
});

async function fixture(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = parseWitnessRequest(req.url, JSON.parse(raw));
    calls.push({ path: req.url, data, method: req.method, cache: req.headers['cache-control'] });
    const reply = await respond(req.url, data);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  return { calls, pin: { node: 'http://127.0.0.1:' + server.address().port, stamp } };
}

function echo(data, item) {
  return { nonce: data.nonce, stamp: data.stamp, head: item };
}

test('four fixed POSTs use fresh challenges, copied inputs and only the named destination', async t => {
  let latest = head;
  const { calls, pin } = await fixture(t, (path, data) => path === '/v7/observe'
    ? { nonce: data.nonce, stamp: data.stamp, ok: true } : echo(data, latest));
  const site = await fixture(t, (_path, data) => echo(data, withdrawn));
  const mutableHead = { ...head };
  const writing = observeWitness(pin, mutableHead);
  mutableHead.version++;
  assert.equal(await writing, true);
  assert.ok(same(calls[0].data.head, head));
  const mutableKey = { ...key };
  const mutablePin = { ...pin };
  const reading = readWitness(mutablePin, mutableKey);
  mutableKey.id = 'different';
  mutablePin.stamp = token();
  assert.ok(same(await reading, head));
  latest = null;
  assert.equal(await readWitness(pin, key), null);
  latest = published({ version: 2 });
  assert.ok(same(await refreshWitness(pin, key), latest));
  assert.ok(same(await readGuarded(site.pin.node, pin, key), withdrawn));
  assert.deepEqual(calls.map(call => call.path), ['/v7/observe', '/v7/check', '/v7/check', '/v7/refresh']);
  assert.ok(site.calls.length === 1 && site.calls[0].path === '/v7/head'
    && site.calls[0].data.witness === pin.node);
  const all = [...calls, ...site.calls];
  assert.ok(all.every(call => call.method === 'POST' && call.cache === 'no-store' && call.data.stamp === stamp));
  assert.equal(new Set(all.map(call => call.data.nonce)).size, all.length);
});

test('reject invalid pins and keys before IO, including when a local destination would otherwise work', async t => {
  const { calls, pin } = await fixture(t, (_path, data) => echo(data, head));
  const local = pin.node;
  for (const node of ['http://remote.invalid', 'http://127.1:1234', 'http://localhost:0',
    'https://example.invalid:443', 'https://name@host.invalid']) {
    assert.throws(() => prepareWitnessRequest('/v7/check', { node, stamp }, key), unavailable);
    assert.throws(() => prepareWitnessRequest('/v7/head', pin, key, node), unavailable);
  }
  for (const node of [local + '/', local + '?x', local + '#', local + '/v7/check']) {
    await assert.rejects(readWitness({ node, stamp }, key), unavailable);
    await assert.rejects(readGuarded(node, pin, key), unavailable);
  }
  await assert.rejects(readGuarded(local, pin, key), unavailable);
  await assert.rejects(readWitness({ ...pin, pair: key.pair }, key), unavailable);
  await assert.rejects(refreshWitness(pin, { ...key, nonce: token() }), unavailable);
  await assert.rejects(observeWitness(pin, { ...head, signature: withdrawn.signature }), unavailable);
  await assert.rejects(readWitness({ ...pin, stamp: 'invalid' }, key), unavailable);
  assert.equal(calls.length, 0);
});

test('explicit localhost resolves directly despite an enabled loopback proxy', { timeout: 6000 }, async t => {
  const local = await fixture(t, (_path, data) => echo(data, head));
  let reachedProxy = false;
  const proxy = createServer((_req, res) => {
    reachedProxy = true;
    res.writeHead(503).end();
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy[Symbol.asyncDispose]());
  const client = `
    import { readWitness } from './transport/witness.mjs';
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const { pin, key } = JSON.parse(raw);
    if (!(await readWitness(pin, key))) process.exitCode = 1;
  `;
  const child = spawn(process.execPath, ['--use-env-proxy', '--input-type=module', '-e', client], {
    cwd: new URL('../../', import.meta.url), timeout: 4000,
    env: { HTTP_PROXY: 'http://127.0.0.1:' + proxy.address().port },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const closed = once(child, 'close');
  const node = local.pin.node.replace('127.0.0.1', 'localhost');
  child.stdin.end(JSON.stringify({ pin: { node, stamp }, key }));
  assert.equal((await closed)[0], 0);
  assert.equal(local.calls.length, 1);
  assert.equal(reachedProxy, false);
});

test('old echoes, forged heads, signed wrong keys and non-boolean acknowledgements fail closed', async t => {
  let reply;
  const { calls, pin } = await fixture(t, (_path, data) => reply(data));
  reply = data => echo(data, head);
  assert.ok(same(await readWitness(pin, key), head));
  for (const change of [
    { nonce: calls[0].data.nonce }, { stamp: token() }, { extra: 0 }, { head: false }, { head: undefined },
    { head: { ...head, version: 2 } }, { head: { ...head, extra: null } },
    { head: published({ pair: pairId(b, w) }) }, { head: published({ id: 'other' }) },
    { head: published({}, createOwner()) },
  ]) {
    reply = data => ({ ...echo(data, head), ...change });
    await assert.rejects(readWitness(pin, key), unavailable);
  }
  for (const change of [{ ok: 1 }, { ok: false }, { ok: true, head }, { ok: true, nonce: token() }]) {
    reply = data => ({ nonce: data.nonce, stamp, ...change });
    await assert.rejects(observeWitness(pin, head), unavailable);
  }
});

test('64 in flight reject overflow immediately, then release the budget', { timeout: 6000 }, async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { calls, pin } = await fixture(t, async (_path, data) => {
    await promise;
    return echo(data, null);
  });
  const pending = Array.from({ length: 64 }, () => readWitness(pin, key));
  try {
    await assert.rejects(refreshWitness(pin, key), unavailable);
  } finally {
    resolve();
  }
  assert.ok((await Promise.all(pending)).every(value => value === null));
  assert.equal(await readWitness(pin, key), null);
  assert.equal(calls.length, 65);
});
