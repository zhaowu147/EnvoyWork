import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { feedKey, signFeed } from '../../core/feed.mjs';
import { openFeedReplica } from '../feed.mjs';

const digest = value => createHash('sha256').update(String(value)).digest('base64url');
const bytes = n => randomBytes(n).toString('base64url');
const batch = (start, count) => Array.from({ length: count }, (_, i) => item(start + i));

function item(seq, kind = 'confirmed', id = seq, expiresAt = null) {
  const fingerprint = kind === 'confirmed' ? digest('post' + seq) : null;
  return { seq, token: digest(id), kind, fingerprint, expiresAt };
}

function delta(after, items, tip = after + items.length) {
  const next = after + items.length;
  return { base: 0, tip, next, more: next < tip, reset: false, items };
}

function reset(after, tip, base = 0) {
  return { base, tip, next: after, more: false, reset: true, items: [] };
}

function snapshot(base, items, more = false, tip = base) {
  return { base, tip, next: more ? items.at(-1).seq : base, more, reset: false, items };
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ew-subscription-'));
  const path = join(root, 'private.db');
  const { privateKey } = generateKeyPairSync('ed25519');
  const f = { path, root, queries: [], page: delta(0, []) };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.ok(req.method === 'POST' && req.url === '/v8/feed');
    const query = JSON.parse(Buffer.concat(chunks));
    f.queries.push(query);
    if (f.wait) {
      f.wait.started.resolve();
      await f.wait.finish.promise;
    }
    if (f.drop) return res.destroy();
    const signed = f.replay ?? signFeed(f.pin, privateKey, query, f.page, f.at ?? Date.now());
    f.signed = signed;
    f.change?.(signed);
    res.writeHead(f.code ?? 200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify(signed));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.pin = { node: 'http://127.0.0.1:' + server.address().port, pair: bytes(32), stamp: bytes(16), key: feedKey(privateKey) };
  f.open = (mode, pin = f.pin) => openFeedReplica({ path, mode, pin });
  f.replica = f.open('create', { ...f.pin });
  f.restart = () => {
    f.replica.close();
    f.replica = f.open('existing');
    return f.replica;
  };
  t.after(() => {
    server.close();
    server.closeAllConnections();
    try { f.replica.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return f;
}

function progress(replica, after, tip, ready) {
  const state = replica.status();
  assert.deepEqual([state.after, state.tip, state.ready], [after, tip, ready]);
}

function query(f, mode, after, base = 0) {
  const q = f.queries.at(-1);
  assert.deepEqual([q.mode, q.after, q.base], [mode, after, base]);
}

test('private creation is exclusive, existing never initializes or changes binding', async t => {
  const f = await fixture(t);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.throws(() => f.open('create'));
  assert.throws(() => f.open('existing'));
  const config = { path: f.path, mode: 'existing', pin: f.pin };
  for (const name of ['missing', 'legacy', 'alias']) {
    const path = join(f.root, name);
    if (name === 'legacy') writeFileSync(path, Buffer.alloc(4096), { mode: 0o600 });
    if (name === 'alias') symlinkSync(f.path, path);
    assert.throws(() => openFeedReplica({ ...config, path }));
  }
  assert.throws(() => f.open(undefined));
  assert.throws(() => f.open('existing', { ...f.pin, extra: true }));
  f.replica.close();
  for (const change of [{ stamp: bytes(16) }, { pair: bytes(32) }, { key: 'ew1:' + bytes(32) },
    { node: 'http://127.0.0.1:1' }]) {
    assert.throws(() => f.open('existing', { ...f.pin, ...change }));
  }
  chmodSync(f.path, 0o644);
  assert.throws(() => f.open('existing'));
  chmodSync(f.path, 0o600);
  const alias = join(f.root, 'link');
  linkSync(f.path, alias);
  assert.throws(() => f.open('existing'));
  rmSync(alias);
  f.restart();
  await f.replica.step();
  progress(f.replica, 0, 0, true);
});

test('one page per challenge, no lease for a gap, fresh check after restart and failed quiet tail', async t => {
  const f = await fixture(t);
  let r = f.replica;
  progress(r, 0, 0, false);
  f.page = delta(0, batch(1, 32), 34);
  assert.deepEqual(await r.step(), r.status());
  progress(r, 32, 34, false);
  assert.ok(r.lookup(digest(1)) === null);
  const old = f.signed;
  r = f.restart();
  f.replay = old;
  await assert.rejects(r.step());
  query(f, 'delta', 32);
  progress(r, 32, 34, false);
  f.replay = null;
  f.page = delta(32, []);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  f.page = delta(32, [item(33, 'pending', 2), item(34, 'conflict', 3)]);
  await r.step();
  progress(r, 34, 34, true);
  assert.ok(r.lookup(digest(1))?.seq === 1);
  assert.ok(r.lookup(digest(2)) === null && r.lookup(digest(3)) === null);
  const until = r.status().until;
  r = f.restart();
  progress(r, 34, 34, false);
  assert.equal(r.status().until, until);
  assert.ok(r.lookup(digest(1)) === null);
  f.page = delta(34, []);
  await r.step();
  assert.ok(r.lookup(digest(1))?.seq === 1);
  f.drop = true;
  await assert.rejects(r.step(), { code: 'UNAVAILABLE' });
  progress(r, 34, 34, false);
  f.drop = false;
  f.page = delta(34, [item(35, 'withdrawn', 1)]);
  await r.step();
  query(f, 'delta', 34);
  progress(r, 35, 35, true);
  assert.ok(r.lookup(digest(1)) === null);
  assert.equal(f.queries.length, 7);
  assert.equal(new Set(f.queries.map(q => q.nonce)).size, 7);
});

test('no partial page, retained higher signed tip even when the last item contradicts a withdrawal', async t => {
  const f = await fixture(t);
  let r = f.replica;
  f.page = delta(0, [item(1, 'withdrawn')]);
  await r.step();
  f.page = delta(1, [item(2), item(3, 'confirmed', 1)]);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  progress(r, 1, 3, false);
  r = f.restart();
  progress(r, 1, 3, false);
  f.page = delta(1, []);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  f.page = delta(1, [item(2, 'confirmed', 4), item(3, 'expired', 5)]);
  await r.step();
  progress(r, 3, 3, true);
  assert.ok(r.lookup(digest(1)) === null && r.lookup(digest(2)) === null);
  assert.ok(r.lookup(digest(4))?.seq === 2 && r.lookup(digest(5)) === null);
});

test('signed time, local rollback, per-post expiry and lease end are checked independently', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await fixture(t);
  let r = f.replica;
  f.page = delta(0, [item(1, 'confirmed', 1, now + 20), item(2)]);
  await r.step();
  const until = r.status().until;
  assert.equal(until, now + 30_000);
  t.mock.timers.tick(20);
  assert.ok(r.lookup(digest(1)) === null && r.lookup(digest(2))?.seq === 2);
  t.mock.timers.setTime(now + 10);
  progress(r, 2, 2, false);
  await assert.rejects(r.step());
  assert.equal(f.queries.length, 1);
  t.mock.timers.setTime(now + 30);
  f.page = delta(2, []);
  for (f.at of [now - 1, now + 2031, now - 30_000]) {
    await assert.rejects(r.step());
    progress(r, 2, 2, false);
    assert.equal(r.status().until, until);
  }
  f.at = now + 30;
  await r.step();
  t.mock.timers.setTime(now + 30_030);
  progress(r, 2, 2, false);
  assert.ok(r.lookup(digest(2)) === null);
  r = f.restart();
  assert.equal(r.status().until, now + 30_030);
  await assert.rejects(r.step());
  progress(r, 2, 2, false);
  f.at = Date.now();
  await r.step();
  assert.ok(r.lookup(digest(1)) === null && r.lookup(digest(2))?.seq === 2);
});

test('bad pages, rate limiting and overlap do not queue, retry or commit', async t => {
  const f = await fixture(t);
  const r = f.replica;
  f.page = delta(0, batch(1, 2));
  f.wait = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
  const pending = r.step();
  await f.wait.started.promise;
  try {
    await assert.rejects(r.step(), { code: 'CONFLICT' });
    assert.throws(() => r.close(), { code: 'CONFLICT' });
  } finally {
    f.wait.finish.resolve();
  }
  await pending;
  f.wait = null;
  f.page = delta(2, batch(3, 2));
  f.code = 429;
  await assert.rejects(r.step(), { code: 'CAPACITY' });
  f.code = 200;
  for (f.change of [
    signed => signed.body.items.shift(),
    signed => signed.body.items.reverse(),
    signed => { signed.body.items[0].fingerprint = digest(123); },
    signed => { signed.body.pair = bytes(32); },
  ]) {
    await assert.rejects(r.step());
    progress(r, 2, 2, false);
  }
  assert.equal(f.queries.length, 6);
  r.close();
  await assert.rejects(r.step());
  assert.ok(r.lookup(digest(1)) === null);
});

test('resume a sparse snapshot, apply a change past its base, never expose partial tables', async t => {
  const f = await fixture(t);
  let r = f.replica;
  const base = 70_000;
  f.page = delta(0, [item(1), item(2, 'withdrawn')]);
  await r.step();
  f.page = reset(2, base);
  await r.step();
  progress(r, 2, base, false);
  f.page = snapshot(base, [item(2, 'withdrawn'), ...batch(200, 31)], true);
  await r.step();
  query(f, 'snapshot', 0);
  assert.ok(r.lookup(digest(200)) === null && r.lookup(digest(1)) === null);
  r.close();
  // Read the isolated fixture only after the subscriber releases its lock.
  const probe = new DatabaseSync(f.path, { readOnly: true });
  try {
    const rows = probe.prepare('SELECT slot,count(*) AS n FROM evidence GROUP BY slot ORDER BY slot').all();
    assert.deepEqual(rows.map(({ n }) => n), [2, 32]);
  } finally {
    probe.close();
  }
  r = f.restart();
  f.page = snapshot(base, [item(base)], false, base + 33);
  await r.step();
  query(f, 'snapshot', 230, base);
  progress(r, 2, base + 33, false);
  r = f.restart();
  f.page = delta(base, [item(base + 1, 'withdrawn', 1), ...batch(base + 2, 31)], base + 33);
  await r.step();
  query(f, 'delta', base);
  progress(r, 2, base + 33, false);
  assert.ok(r.lookup(digest(base)) === null);
  r = f.restart();
  f.page = delta(base + 32, [item(base + 33, 'pending', 200)]);
  await r.step();
  query(f, 'delta', base + 32);
  progress(r, base + 33, base + 33, true);
  assert.ok(r.lookup(digest(1)) === null && r.lookup(digest(2)) === null && r.lookup(digest(200)) === null);
  assert.ok(r.lookup(digest(base))?.seq === base && r.lookup(digest(230))?.seq === 230);
  r = f.restart();
  f.page = delta(base + 33, []);
  await r.step();
  progress(r, base + 33, base + 33, true);
  assert.ok(r.lookup(digest(1)) === null);
});

test('resets during scan and catchup retain known vetoes across generations and restarts', async t => {
  const f = await fixture(t);
  let r = f.replica;
  const base = 70_000;
  f.page = reset(0, base);
  await r.step();
  const rows = [item(7, 'withdrawn'), ...batch(30, 31)];
  f.page = snapshot(base, rows, true);
  await r.step();
  f.page = snapshot(base, [item(base, 'confirmed', 30)]);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  progress(r, 0, base, false);
  f.page = reset(60, base * 2, base);
  await r.step();
  query(f, 'snapshot', 60, base);
  r = f.restart();
  f.page = snapshot(base * 2, [item(base * 2, 'confirmed', 7)]);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  query(f, 'snapshot', 0);
  f.page = snapshot(base * 2, [item(base * 2)]);
  await r.step();
  f.page = delta(base * 2, []);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  progress(r, 0, base * 2, false);
  f.page = reset(base * 2, base * 3);
  await r.step();
  query(f, 'delta', base * 2);
  r = f.restart();
  f.page = snapshot(base * 3, rows, true);
  await r.step();
  query(f, 'snapshot', 0);
  f.page = snapshot(base * 3, [item(base * 2), item(base * 3)]);
  await r.step();
  f.page = delta(base * 3, []);
  await r.step();
  progress(r, base * 3, base * 3, true);
  assert.ok(r.lookup(digest(7)) === null && r.lookup(digest(base * 2))?.seq === base * 2);
});

test('a new snapshot cannot rewrite an applied sequence or reissue an old state', async t => {
  const f = await fixture(t);
  let r = f.replica;
  const base = 80_000;
  f.page = delta(0, [item(1), item(2, 'conflict', 1), item(3, 'withdrawn')]);
  await r.step();
  f.page = reset(3, base);
  await r.step();
  for (const stale of [item(1), item(2, 'confirmed', 1), item(2), item(4, 'pending', 3)]) {
    f.page = snapshot(base, [stale, item(base)]);
    await assert.rejects(r.step(), { code: 'CONFLICT' });
    progress(r, 3, base, false);
  }
  f.page = snapshot(base, [item(2, 'conflict', 1), item(3, 'withdrawn'), item(base)]);
  await r.step();
  r = f.restart();
  progress(r, 3, base, false);
  f.page = delta(base, []);
  await r.step();
  progress(r, base, base, true);
  assert.ok(r.lookup(digest(1)) === null && r.lookup(digest(3)) === null);
  const next = base * 2;
  f.page = reset(base, next);
  await r.step();
  f.page = snapshot(next, [item(2, 'conflict', 1), item(3, 'withdrawn'), item(next, 'pending', base)]);
  await r.step();
  f.page = delta(next, []);
  await r.step();
  progress(r, next, next, true);
  assert.ok(r.lookup(digest(base)) === null);
});

test('a higher authenticated tip with a regressed issue time blocks the prior lease across restart', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await fixture(t);
  let r = f.replica;
  f.page = delta(0, [item(1)]);
  await r.step();
  f.at = now - 100;
  f.page = delta(1, [item(2, 'withdrawn', 1)]);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  r = f.restart();
  progress(r, 1, 2, false);
  f.at = now;
  f.page = delta(1, []);
  await assert.rejects(r.step(), { code: 'CONFLICT' });
  f.page = delta(1, [item(2, 'withdrawn', 1)]);
  await r.step();
  progress(r, 2, 2, true);
  assert.ok(r.lookup(digest(1)) === null);
});

test('orderly restart after observing expiry retains a clock floor without renewing the lease', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await fixture(t);
  f.page = delta(0, [item(1, 'confirmed', 1, now + 500)]);
  const before = await f.replica.step();
  t.mock.timers.tick(500);
  assert.ok(f.replica.lookup(digest(1)) === null);
  const r = f.restart();
  t.mock.timers.setTime(now + 200);
  f.page = delta(1, []);
  await assert.rejects(r.step());
  assert.equal(f.queries.length, 1);
  assert.equal(r.status().until, before.until);
  t.mock.timers.setTime(now + 501);
  await r.step();
  progress(r, 1, 1, true);
  assert.ok(r.lookup(digest(1)) === null);
});
