import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createOwner, pairId } from '../index.mjs';
import { signFeed } from '../feed.mjs';
import { readFeed } from '../../transport/feed.mjs';

const cursor = { mode: 'delta', after: 0, base: 0 };
const page = { base: 0, tip: 0, next: 0, more: false, reset: false, items: [] };
const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

async function witness(t, respond) {
  const { owner, privateKey } = createOwner();
  let requests = 0;
  let failed = false;
  const server = createServer(async (req, res) => {
    requests++;
    try {
      if (req.url !== '/v8/feed' || req.method !== 'POST') throw new Error();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const issue = data => JSON.stringify(signFeed(pin, privateKey, request, data, Date.now()));
      await respond(res, request, issue);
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
    assert.equal(failed, false, 'fixture failed to serve a challenge');
  });
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    pair: pairId('https://a.invalid', 'https://b.invalid'),
    key: owner, stamp: randomBytes(16).toString('base64url'),
  };

  return { pin, count: () => requests };
}

async function fixture(t) {
  let respond;
  const { pin, count } = await witness(t, (res, _request, issue) => respond(res, issue(page)));
  return async (label, reply, expected = 'UNAVAILABLE', budget = 2000) => {
    respond = reply;
    const before = count();
    const outcome = await readFeed(pin, cursor, performance.now() + budget).then(
      body => body.tip === 0 ? 'OK' : 'unexpected',
      error => error.code,
    );
    assert.equal(outcome, expected, label);
    assert.equal(count() - before, 1, label + ' must issue one request');
  };
}

test('feed copies the pin and cursor, accepts a full snapshot and refuses same-cursor replay', async t => {
  const items = Array.from({ length: 33 }, (_, index) => ({
    seq: index + 1, token: randomBytes(32).toString('base64url'),
    kind: 'pending', fingerprint: null, expiresAt: null,
  }));
  const challenges = new Set();
  let previous;
  const { pin, count } = await witness(t, (res, request, issue) => {
    challenges.add(request.nonce);
    res.writeHead(200, headers);
    if (request.mode === 'delta') {
      previous ??= issue({ ...page, tip: 33, next: 33 });
      res.end(previous);
      return;
    }
    const batch = items.slice(request.after, request.after + 32);
    const next = batch.at(-1).seq;
    res.end(issue({ ...page, tip: 33, base: 33, next, more: next < 33, items: batch }));
  });
  const target = { ...pin };
  const start = { ...cursor, mode: 'snapshot' };
  const first = readFeed(target, start);
  target.key = createOwner().owner;
  start.mode = 'delta';
  const full = await first;
  assert.equal(full.items.length, 32);
  assert.equal(full.more, true);
  const end = await readFeed(pin, { mode: 'snapshot', after: full.next, base: full.base });
  assert.equal(end.next, 33);
  assert.equal(end.items.length, 1);
  const progress = { ...cursor, after: end.base };
  assert.equal((await readFeed(pin, progress)).items.length, 0);
  await assert.rejects(readFeed(pin, progress), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  assert.equal(challenges.size, 4);
  assert.equal(count(), 4);
});

test('feed limits in-flight work to eight, rejects excess immediately and releases slots', async t => {
  const gate = Promise.withResolvers();
  const { pin, count } = await witness(t, async (res, _request, issue) => {
    await gate.promise;
    res.writeHead(200, headers);
    res.end(issue(page));
  });
  const pending = Promise.allSettled(Array.from({ length: 8 }, () => readFeed(pin, cursor)));
  try {
    await t.waitFor(() => count() === 8, { timeout: 2000 });
    await assert.rejects(readFeed(pin, cursor), { code: 'CAPACITY' });
  } finally {
    gate.resolve();
  }
  assert.ok((await pending).every(r => r.status === 'fulfilled' && r.value.tip === 0));
  assert.equal((await readFeed(pin, cursor)).tip, 0);
  assert.equal(count(), 9);
});

test('invalid local input and an elapsed deadline never reach the server', async t => {
  const { pin, count } = await witness(t, res => res.destroy());
  for (const args of [
    [{ ...pin, node: pin.node + '/' }, cursor], [pin, { ...cursor, nonce: 'caller' }],
    [pin, { ...cursor, base: 1 }], [pin, cursor, NaN], [pin, cursor, null],
  ]) await assert.rejects(readFeed(...args), { code: 'INVALID_INPUT' });
  await assert.rejects(readFeed(pin, cursor, performance.now() - 1), { code: 'UNAVAILABLE' });
  assert.equal(count(), 0);
});

test('feed rejects ambiguous JSON before signature normalization', async t => {
  const check = await fixture(t);
  for (const [label, change] of [
    ['duplicate', text => text.replace('"tip":0', '"tip":0,"tip":0')],
    ['escaped duplicate', text => text.replace('"tip":0', '"ti\\u0070":1,"tip":0')],
    ['decimal', text => text.replace('"tip":0', '"tip":0.0')],
    ['exponent', text => text.replace('"v":8', '"v":8e0')],
    ['negative zero', text => text.replace('"tip":0', '"tip":-0')],
    ['invalid UTF-8', text => Buffer.concat([Buffer.from(text), Buffer.of(0xc0, 0xaf)])],
  ]) {
    await check(label, (res, text) => {
      res.writeHead(200, headers);
      res.end(change(text));
    });
  }
});

test('feed enforces the byte limit with declared and streamed responses', async t => {
  const check = await fixture(t);
  for (const size of [65536, 65537]) {
    const expected = size === 65536 ? 'OK' : 'UNAVAILABLE';
    await check('declared ' + size, (res, text) => {
      res.writeHead(200, { ...headers, 'Content-Length': size });
      res.end(text.padEnd(size));
    }, expected);
    await check('chunked ' + size, (res, text) => {
      res.writeHead(200, headers);
      res.write(text.padEnd(65535));
      res.end(' '.repeat(size - 65535));
    }, expected);
  }
});

test('feed rejects HTTP failures and never follows redirects or retries', async t => {
  const check = await fixture(t);
  for (const [label, fields] of [
    ['cacheable', { 'Content-Type': 'application/json' }],
    ['wrong media', { ...headers, 'Content-Type': 'text/plain' }],
    ['large headers', { ...headers, 'X-Pad': 'a'.repeat(8193) }],
  ]) {
    await check(label, (res, text) => {
      res.writeHead(200, fields);
      res.end(text);
    });
  }
  for (const [status, code] of [[307, 'UNAVAILABLE'], [409, 'CONFLICT'], [429, 'CAPACITY']]) {
    await check(String(status), (res, text) => {
      res.writeHead(status, { ...headers, Location: '/v8/feed' });
      res.end(text);
    }, code);
  }
  await check('connection lost', res => res.destroy());
  await check('truncated', (res, text) => {
    res.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(text) + 1 });
    res.write(text);
    res.socket.end();
  });
});

test('feed deadline closes an unfinished response before a fresh independent call', async t => {
  const check = await fixture(t);
  let closed = false;
  await check('deadline', res => {
    res.once('close', () => { closed = true; });
    res.writeHead(200, headers);
    res.write('{');
  }, 'UNAVAILABLE', 400);
  await t.waitFor(() => closed, { timeout: 1500 });
  await check('new request', (res, text) => {
    res.writeHead(200, headers);
    res.end(text);
  }, 'OK');
});
