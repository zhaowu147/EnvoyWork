import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createOwner, pairId } from '../index.mjs';
import { signFeed } from '../feed.mjs';
import { createDisplayTree, signDisplay } from '../display.mjs';
import { readDisplayFeed, readFeed } from '../../transport/feed.mjs';

const delta = { mode: 'delta', base: 0, after: 0 };
const empty = { base: 0, tip: 0, next: 0, more: false, reset: false, items: [] };
const full = {
  ...empty, tip: 32, next: 32,
  items: Array.from({ length: 32 }, (_, i) => ({
    seq: i + 1, token: randomBytes(32).toString('base64url'),
    kind: 'pending', fingerprint: null, expiresAt: null,
  })),
};

async function fixture(t) {
  const { owner, privateKey } = createOwner();
  const root = createDisplayTree().root();
  let calls = 0;
  let failed = false;
  let serve;
  const server = createServer(async (req, res) => {
    calls++;
    try {
      if (req.method !== 'POST' || req.url !== '/v9/feed') throw new Error();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const at = Date.now();
      const page = (data, sent = request) => signFeed(pin, privateKey, sent, data, at);
      const seal = (tip, time = at, source = pin) =>
        signDisplay(source, privateKey, { tip, root, at: time });
      const wire = serve({ request, at, page, seal, pin });
      if (wire === null) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(typeof wire === 'string' ? wire : JSON.stringify(wire));
    } catch {
      failed = true;
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const stopped = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await stopped;
    assert.equal(failed, false, 'synthetic witness failed');
  });
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    key: owner, stamp: randomBytes(16).toString('base64url'),
    pair: pairId('https://a.invalid', 'https://b.invalid'),
  };
  return async (label, reply, { cursor = delta, accept = false, budget = 2000 } = {}) => {
    serve = reply;
    const before = calls;
    const outcome = await readDisplayFeed(pin, cursor, performance.now() + budget).then(
      value => ({ status: 'OK', value }), error => ({ status: error.code }),
    );
    assert.equal(failed, false, label);
    assert.equal(calls - before, 1, label);
    assert.equal(outcome.status, accept ? 'OK' : 'UNAVAILABLE', label);
    return outcome.value;
  };
}

test('v9 seals even a full final delta and excludes seals on partial, reset and snapshot pages', async t => {
  const read = await fixture(t);
  let issued;
  const result = await read('full', ({ page, seal }) => {
    issued = { page: page(full), seal: seal(32) };
    return issued;
  }, { accept: true });
  assert.equal(result.page.items.length, 32);
  assert.ok(result.page.nonce === issued.page.body.nonce);
  assert.ok(result.seal.signature === issued.seal.signature);
  assert.equal(result.seal.body.tip, 32);

  for (const [label, data, cursor] of [
    ['partial', { ...full, more: true, tip: 33 }, delta],
    ['reset', { ...empty, reset: true, tip: 65537 }, delta],
    ['snapshot', { ...full, base: 32 }, { ...delta, mode: 'snapshot' }],
  ]) {
    const valid = await read(label, ({ page }) => ({ page: page(data), seal: null }),
      { accept: true, cursor });
    assert.ok(valid.seal === null);
    await read(label, ({ page, seal }) => ({ page: page(data), seal: seal(data.tip) }), { cursor });
  }
});

test('v9 checks both signatures, identical source, challenge, progress and issuance time', async t => {
  const read = await fixture(t);
  let first;
  await read('empty', ({ page, seal }) => {
    first = { page: page(empty), seal: seal(0) };
    return first;
  }, { accept: true });
  await read('replay', () => first);
  await read('tip', ({ page, seal }) => ({ page: page(empty), seal: seal(1) }));
  await read('time', ({ page, seal, at }) => ({ page: page(empty), seal: seal(0, at - 1) }));
  await read('source', ({ page, seal, pin, at }) => ({
    page: page(empty), seal: seal(0, at, { ...pin, node: 'https://other.invalid' }),
  }));
  await read('changed root', ({ page, seal }) => {
    const signed = seal(0);
    signed.body.root = randomBytes(32).toString('base64url');
    return { page: page(empty), seal: signed };
  });
  await read('changed signature', ({ page, seal }) => ({
    page: { ...page(empty), signature: first.seal.signature }, seal: seal(0),
  }));
});

test('v9 refuses downgrade, ambiguous JSON and oversized or stalled responses without retry', async t => {
  const read = await fixture(t);
  await read('v8', ({ page }) => page(empty));
  await read('missing seal', ({ page }) => ({ page: page(empty) }));
  await read('null seal', ({ page }) => ({ page: page(empty), seal: null }));
  const encode = ({ page, seal }) => JSON.stringify({ page: page(empty), seal: seal(0) });
  await read('duplicate', ctx => encode(ctx).replace('"v":9', '"v":9,"v":9'));
  await read('noncanonical', ctx => encode(ctx).replace('"v":9', '"v":9.0'));
  await read('unknown', ctx => '{"extra":0,' + encode(ctx).slice(1));
  await read('at limit', ctx => encode(ctx).padEnd(65536), { accept: true });
  await read('oversize', ctx => encode(ctx).padEnd(65537));
  await read('deadline', () => null, { budget: 250 });
  await read('recovery', encode, { accept: true });
});

test('v8 and v9 clients share the same eight in-flight slots', async t => {
  let calls = 0;
  const pending = [];
  const server = createServer((_req, res) => {
    calls++;
    pending.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    key: createOwner().owner, stamp: randomBytes(16).toString('base64url'),
    pair: pairId('https://a.invalid', 'https://b.invalid'),
  };
  const work = Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
    (i % 2 ? readFeed : readDisplayFeed)(pin, delta)));
  try {
    await t.waitFor(() => assert.equal(calls, 8), { timeout: 2000 });
    await assert.rejects(readFeed(pin, delta), { code: 'CAPACITY' });
    await assert.rejects(readDisplayFeed(pin, delta), { code: 'CAPACITY' });
  } finally {
    for (const response of pending) response.destroy();
  }
  assert.ok((await work).every(result => result.reason?.code === 'UNAVAILABLE'));
  assert.equal(calls, 8);
});
