import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDisplayTree, signDisplay, verifyProof } from '../../core/display.mjs';
import { feedItem, feedKey, signFeed } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openDisplay } from '../display.mjs';
import { openFeedReplica } from '../feed.mjs';

const bytes = n => randomBytes(n).toString('base64url');
const confirmed = (seq, record) => feedItem(seq, 'confirmed', toHead(record));

function delta(after, items, tip = after + items.length) {
  const next = after + items.length;
  return { base: 0, tip, next, more: next < tip, reset: false, items };
}

function other(seq) {
  return { seq, kind: 'confirmed', token: bytes(32), fingerprint: bytes(32), expiresAt: null };
}

async function until(condition, budget = 3000) {
  const deadline = performance.now() + budget;
  while (!condition()) {
    assert.ok(performance.now() < deadline, 'condition timed out');
    await sleep(5);
  }
}

// Production transport and signatures, with controlled deltas and faults.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ew-display-'));
  const path = join(dir, 'view.db');
  const signer = generateKeyPairSync('ed25519').privateKey;
  const f = { requests: [], tree: createDisplayTree() };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.ok(req.method === 'POST' && req.url === '/v9/feed');
    const query = JSON.parse(Buffer.concat(chunks));
    assert.deepEqual(Object.keys(query).sort(), ['after', 'base', 'mode', 'nonce', 'pair', 'stamp']);
    f.requests.push(query);
    const data = await f.reply(query);
    if (!data) return res.destroy();
    const at = Date.now();
    const page = signFeed(f.pin, signer, query, data, at);
    const seal = data.reset || data.more || query.mode !== 'delta' ? null
      : signDisplay(f.pin, signer, { tip: data.tip, root: f.root ?? f.tree.root(), at });
    res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ page, seal }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.pin = {
    node: 'http://127.0.0.1:' + server.address().port, key: feedKey(signer),
    stamp: bytes(16), pair: bytes(32),
  };
  const { owner, privateKey } = createOwner();
  f.publish = (id, version = 1, changes) => signPost({
    action: 'publish', id, owner, version, pair: f.pin.pair, audience: 'public',
    contact: false, expiresAt: null, text: 'sample', keywords: [], ...changes,
  }, privateKey);
  f.withdraw = (seq, id) => feedItem(seq, 'withdrawn', toHead(signPost({
    action: 'withdraw', id, owner, version: 2, pair: f.pin.pair,
  }, privateKey)));
  f.open = (mode = 'existing', pin = f.pin) => openDisplay({ path, mode, pin });
  f.openV8 = () => openFeedReplica({ path, mode: 'existing', pin: f.pin });
  f.display = f.open('create');
  f.start = () => { f.worker = f.display.start(); };
  f.restart = async () => {
    await f.worker.stop();
    f.display.close();
    f.display = f.open();
  };
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    try {
      await f.worker?.stop();
      f.display.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return f;
}

test('catching up never signs a partial view, then supports only the exact confirmed publication', async t => {
  const f = await fixture(t);
  const original = f.publish('one');
  const revised = f.publish('one', 2);
  const old = f.publish('old');
  const conflict = f.publish('fork');
  const pending = f.publish('pending');
  const expired = f.publish('expired', 1, { expiresAt: Date.now() - 1 });
  const rows = [
    confirmed(1, original), confirmed(2, old), f.withdraw(3, 'old'),
    feedItem(4, 'conflict', toHead(conflict)), feedItem(5, 'pending', toHead(pending)),
    confirmed(6, expired), ...Array.from({ length: 26 }, (_, i) => other(7 + i)),
    confirmed(33, revised),
  ];
  for (const item of rows) f.tree.set(item);
  const end = Promise.withResolvers();
  f.reply = ({ after }) => after ? end.promise : delta(0, rows.slice(0, 32), 33);
  const { proof } = f.display;
  assert.ok(proof(original) === null);
  f.start();
  assert.throws(f.display.start, { code: 'CONFLICT' });
  assert.throws(f.display.close, { code: 'CONFLICT' });
  await until(() => f.requests.length === 2);
  assert.deepEqual(f.requests.map(q => q.after), [0, 32]);
  assert.ok(proof(original) === null);
  assert.ok([old, conflict, pending, expired].every(record => proof(record) === false));
  end.resolve(delta(32, [rows.at(-1)]));
  await until(() => proof(revised));
  assert.ok(proof(original) === false && proof(old) === false);
  assert.ok(proof(f.publish('unknown')) === null && proof(f.publish('one', 2, { pair: bytes(32) })) === null);
  assert.ok(proof({ ...revised, signature: original.signature }) === null);
  const first = proof(revised);
  assert.equal(verifyProof(f.pin, revised, first).tip, 33);
  first.siblings.fill(null);
  assert.equal(verifyProof(f.pin, revised, proof(revised)).tip, 33);
  assert.equal(f.requests.length, 2);
  await f.restart();
  assert.ok(f.display.proof(revised) === null && f.display.proof(old) === false);
  f.reply = ({ after }) => delta(after, []);
  f.start();
  await until(() => f.display.proof(revised));
  assert.equal(verifyProof(f.pin, revised, f.display.proof(revised)).tip, 33);
  assert.equal(f.requests.at(-1).after, 33);
  await f.worker.stop();
  assert.ok(f.display.proof(revised) === null && f.display.proof(old) === false);
  f.display.close();
  assert.throws(() => f.open('existing', { ...f.pin, stamp: bytes(16) }));
  assert.throws(() => f.open('create'));
  assert.throws(f.openV8);
});

test('durable staging vetoes survive interrupted rebuilds and a second reset, cutover needs a fresh seal', async t => {
  const f = await fixture(t);
  const removed = f.publish('removed');
  const keep = f.publish('keep');
  const first = confirmed(1, removed);
  f.tree.set(first);
  f.reply = () => delta(0, [first]);
  f.start();
  await until(() => f.display.proof(removed));
  await f.restart();
  const base = 70_000;
  const withdrawn = f.withdraw(2, 'removed');
  const prior = [withdrawn, ...Array.from({ length: 31 }, (_, i) => other(3 + i))];
  const reset = (after, tip) => ({ ...delta(after, [], tip), reset: true, more: false });
  f.reply = q => q.mode === 'delta' ? reset(q.after, base) : {
    items: prior,
    base, tip: base, next: 33, more: true, reset: false,
  };
  f.start();
  await until(() => f.display.proof(removed) === false);
  await f.restart();
  assert.ok(f.display.proof(removed) === false);
  const newer = base * 2;
  const staging = Promise.withResolvers();
  f.reply = q => q.base === base ? { ...reset(33, newer), base } : staging.promise;
  f.start();
  await until(() => f.requests.at(-1).mode === 'snapshot' && f.requests.at(-1).base === 0
    && f.requests.length >= 5);
  assert.ok(f.display.proof(removed) === false);
  // The new snapshot must cover all tokens known from the interrupted one.
  const rows = prior.map((item, i) => i === 0 ? item : { ...item, seq: 99 + i });
  const last = confirmed(newer, keep);
  const different = f.publish('keep', 2);
  f.tree = createDisplayTree();
  f.tree.load([...rows, last]);
  staging.resolve({ items: rows, base: newer, tip: newer, next: rows.at(-1).seq, more: true, reset: false });
  f.reply = q => {
    assert.ok(q.mode === 'snapshot' && q.after === rows.at(-1).seq);
    return { items: [last], base: newer, tip: newer, next: newer, more: false, reset: false };
  };
  await until(() => f.display.proof(different) === false);
  await f.restart();
  assert.ok(f.display.proof(keep) === null && f.display.proof(removed) === false);
  f.reply = q => {
    assert.ok(q.mode === 'delta' && q.after === newer && !q.base);
    return delta(newer, []);
  };
  f.start();
  await until(() => f.display.proof(keep));
  assert.equal(verifyProof(f.pin, keep, f.display.proof(keep)).tip, newer);
  assert.ok(f.display.proof(removed) === false);
});

test('a signed fork survives reopen at the same tip, a higher valid tip recovers', async t => {
  const f = await fixture(t);
  const record = f.publish('row');
  const first = confirmed(1, record);
  f.tree.set(first);
  f.root = bytes(32);
  f.reply = q => {
    if (!q.after) return delta(0, [first]);
    f.root = null;
    if (f.requests.length <= 3) return delta(1, []);
    const next = other(2);
    f.tree.set(next);
    return delta(1, [next]);
  };
  f.start();
  await until(() => f.requests.length === 2);
  assert.ok(f.display.proof(record) === null);
  await f.restart();
  f.start();
  await until(() => f.display.proof(record), 4000);
  assert.equal(verifyProof(f.pin, record, f.display.proof(record)).tip, 2);
  assert.deepEqual(f.requests.map(query => query.after), [0, 1, 1, 1]);
});

test('original deadline and local clock rollback stop a proof before its signed lifetime', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await fixture(t);
  const early = f.publish('early', 1, { expiresAt: now + 5000 });
  const later = f.publish('later');
  const rows = [confirmed(1, early), confirmed(2, later)];
  f.tree.load(rows);
  f.reply = ({ after }) => delta(after, rows.slice(after));
  f.start();
  await until(() => f.display.proof(early));
  t.mock.timers.setTime(now + 5000);
  assert.ok(f.display.proof(early) === false);
  t.mock.timers.setTime(now + 4999);
  assert.ok(f.display.proof(early) === false);
  assert.ok(f.display.proof(later) === null);
  t.mock.timers.setTime(now + 6000);
  assert.ok(f.display.proof(later) === null);
  await f.restart();
  f.start();
  await until(() => f.display.proof(later));
  t.mock.timers.setTime(now + 36_000);
  assert.ok(f.display.proof(later) === null);
});

test('idle refresh failure suspends live proofs but retains the withdrawal, then recovers', async t => {
  const f = await fixture(t);
  const record = f.publish('current');
  const removed = f.publish('removed');
  const rows = [confirmed(1, record), f.withdraw(2, 'removed')];
  f.tree.set(rows[0]);
  f.reply = ({ after }) => f.requests.length === 2 ? null : delta(after, rows.slice(after));
  f.start();
  await until(() => f.display.proof(record));
  await until(() => f.requests.length === 2 && f.display.proof(record) === null, 13_000);
  assert.ok(f.display.proof(removed) === false);
  await until(() => f.display.proof(record));
  assert.deepEqual(f.requests.map(q => q.after), [0, 2, 2]);
  assert.equal(new Set(f.requests.map(q => q.nonce)).size, 3);
  await f.worker.stop();
  assert.ok(f.display.proof(record) === null);
});
