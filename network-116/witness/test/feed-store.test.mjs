import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDisplayTree } from '../../core/display.mjs';
import { feedItem, signFeed, verifyFeed } from '../../core/feed.mjs';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { bindFeed } from '../feed-store.mjs';
import { openStore } from '../store.mjs';

const node = 'http://127.0.0.1:19003';
const a = 'http://127.0.0.1:19001';
const b = 'http://127.0.0.1:19002';
const pair = pairId(a, b);
const delta = (after = 0) => ({ mode: 'delta', after, base: 0 });
const snapshot = (after = 0, base = 0) => ({ mode: 'snapshot', after, base });
const hash = value => createHash('sha256').update(value).digest('base64url');

function fixture(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'ew-feed-'));
  const path = join(tmp.path, 'isolated #1.sqlite');
  const signer = createOwner();
  const feedKey = signer.owner;
  const { owner, privateKey } = createOwner();
  const key = { pair, owner, id: 'sample' };
  const handles = [];
  t.after(() => {
    try {
      for (const store of handles) store.close();
    } finally {
      tmp.remove();
    }
  });
  function open(mode = 'create', overrides = {}) {
    const store = openStore({ node, a, b, mode, path, feedKey, ...overrides });
    handles.push(store);
    return store;
  }
  function head(version, options = {}) {
    const fields = options.action === 'withdraw' ? {} : {
      action: 'publish', audience: 'public', text: 'sample', keywords: [],
      contact: false, expiresAt: null,
    };
    return toHead(signPost({ ...key, version, ...fields, ...options }, privateKey));
  }
  function signedPage(store, query) {
    const pin = { node, pair, stamp: store.stamp, key: feedKey };
    const request = { ...query, pair, stamp: pin.stamp, nonce: randomBytes(16).toString('base64url') };
    const at = Date.now();
    const signed = signFeed(pin, signer.privateKey, request, store.feed(query), at);
    return verifyFeed(pin, request, signed, at);
  }
  return { open, head, key, path, signedPage };
}

test('version 1 stays separate and a version 2 restart needs the same public identity', t => {
  const { open, head, path, key } = fixture(t);
  const plain = { feedKey: undefined, path: path + '.legacy' };
  const old = open('create', plain);
  assert.equal(old.feed, undefined);
  old.observe(head(1));
  old.close();
  assert.throws(() => open('existing', { path: plain.path }), { code: 'UNAVAILABLE' });
  assert.equal(open('existing', plain).snapshot(key).kind, 'pending');
  for (const feedKey of [null, '', {}, 'bad']) {
    assert.throws(() => open('create', { feedKey }), { code: 'INVALID_INPUT' });
    assert.ok(!existsSync(path));
  }
  const store = open();
  const { stamp } = store;
  store.observe(head(1));
  store.close();
  assert.throws(() => store.feed(delta()), { code: 'UNAVAILABLE' });
  for (const feedKey of [undefined, createOwner().owner]) {
    assert.throws(() => open('existing', { feedKey }), { code: 'UNAVAILABLE' });
  }
  const reopened = open('existing');
  assert.ok(stamp === reopened.stamp && reopened.pair === pair);
  assert.equal(reopened.feed(delta()).tip, 1);
});

test('only real durable transitions advance the sequence, with a minimal public projection', t => {
  const { open, head, key, signedPage } = fixture(t);
  const store = open();
  const first = head(1);
  const newer = head(2);
  const token = hash(JSON.stringify([pair, key.owner, key.id]));
  const expected = [];
  function step(kind, active) {
    expected.push(kind);
    const page = store.feed(delta());
    assert.deepEqual(page.items.map(item => item.kind), expected);
    assert.equal(page.tip, expected.length);
    const item = page.items.at(-1);
    assert.deepEqual(Object.keys(item).sort(), ['expiresAt', 'fingerprint', 'kind', 'seq', 'token']);
    assert.ok(item.token === token && item.seq === expected.length);
    assert.ok(item.fingerprint === (active ? hash(active.signature) : null));
    assert.ok(item.expiresAt === (active?.expiresAt ?? null));
  }

  store.observe(first);
  store.observe(first);
  assert.throws(() => store.observe({ ...first, version: 2 }), { code: 'INVALID_RECORD' });
  step('pending');
  store.reconcile(key, 1, [first, first]);
  store.reconcile(key, 2, [first, first]);
  store.reconcile(key, 2, [undefined, undefined]);
  step('confirmed', first);
  store.reconcile(key, 2, [first, null]);
  step('pending');
  store.reconcile(key, 3, [first, first]);
  step('confirmed', first);
  store.observe(head(1, { text: 'different' }));
  step('conflict');
  store.observe(newer);
  store.reconcile(key, 5, [newer, newer]);
  step('pending');
  store.reconcile(key, 6, [newer, newer]);
  step('confirmed', newer);
  store.reconcile(key, 7, [head(3), undefined]);
  step('pending');
  store.observe(head(4));
  step('pending');
  store.observe(head(1, { action: 'withdraw' }));
  store.observe(head(5));
  store.reconcile(key, 9, [newer, newer]);
  step('withdrawn');
  const current = signedPage(store, snapshot());
  assert.equal(current.items.length, 1);
  assert.equal(current.items[0].kind, 'withdrawn');
  assert.equal(current.items[0].seq, expected.length);
  assert.deepEqual(signedPage(store, delta()).items.map(item => item.kind), expected);
  const idle = signedPage(store, delta(expected.length));
  assert.ok(!idle.reset && !idle.more && idle.tip === idle.next && idle.items.length === 0);
});

test('snapshot keys changed on either side of a page boundary are covered by the suffix', t => {
  const { open, head, signedPage } = fixture(t);
  const store = open();
  const page = request => signedPage(store, request);
  assert.equal(page(snapshot()).base, 0);
  for (let i = 1; i <= 34; i++) {
    const original = head(1, { id: String(i) });
    store.reconcile(original, 0, [original, original]);
  }
  const first = page(snapshot());
  assert.ok(first.more && first.next === 32 && first.base === 34);
  store.observe(head(2, { id: '1' }));
  store.observe(head(2, { id: '34', action: 'withdraw' }));
  const last = page(snapshot(first.next, first.base));
  assert.deepEqual(last.items.map(item => item.seq), [33]);
  assert.ok(!last.more && last.next === first.base && last.tip === 36);
  store.observe(head(2, { id: '33', action: 'withdraw' }));
  const emptyTail = page(snapshot(first.next, first.base));
  assert.ok(!emptyTail.more && emptyTail.items.length === 0 && emptyTail.next === 34);
  const changes = page(delta(emptyTail.next));
  assert.deepEqual(changes.items.map(item => [item.seq, item.kind]),
    [[35, 'pending'], [36, 'withdrawn'], [37, 'withdrawn']]);
  const rebuilt = new Map([...first.items, ...changes.items].map(item => [item.token, item.kind]));
  assert.equal(rebuilt.size, 34);
  assert.equal(rebuilt.get(first.items[0].token), 'pending');
  assert.equal([...rebuilt.values()].filter(kind => kind === 'withdrawn').length, 2);
});

test('an aborted page rolls back expiry, its log item and its tip together', t => {
  const { open, head, key } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = open();
  const current = head(1, { expiresAt: now + 10 });
  store.reconcile(key, 0, [current, current]);
  now += 10;
  assert.throws(() => store.feed(delta(3)), { code: 'CONFLICT' });
  now -= 10;
  assert.ok(store.check(key)?.signature === current.signature);
  assert.equal(store.feed(delta()).tip, 1);
  now += 10;
  assert.ok(store.check(key) === null);
  store.close();
  now -= 10;
  const again = open('existing');
  assert.ok(again.check(key) === null);
  const { tip, items } = again.feed(delta());
  assert.equal(tip, 2);
  assert.equal(items[0].expiresAt, current.expiresAt);
  assert.deepEqual(items.map(item => item.kind), ['confirmed', 'expired']);
});

test('idle polling persists at most 32 expirations per page, including pending publications', t => {
  const { open, head, signedPage } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = open();
  for (let i = 1; i <= 34; i++) {
    const post = head(1, { id: String(i), expiresAt: now + 1 });
    if (i % 2) store.observe(post);
    else store.reconcile(post, 0, [post, post]);
  }
  now++;
  const first = signedPage(store, delta(34));
  assert.equal(first.tip, 66);
  assert.ok(first.items.length === 32 && first.items.every(item => item.kind === 'expired'));
  const rest = signedPage(store, delta(first.next));
  assert.equal(rest.tip, 68);
  assert.ok(rest.items.length === 2 && rest.items.every(item => item.kind === 'expired'));
  assert.equal(store.feed(delta(rest.next)).tip, 68);
});

test('bad cursor, future baseline and a truncated event window fail closed', t => {
  const { open, head, path } = fixture(t);
  const store = open();
  for (const input of [undefined, [], {}, { ...delta(), extra: 1 }, { ...delta(), base: 1 },
    { ...delta(), mode: 'other' }, snapshot(0, 1), snapshot(1, 1), delta(-0), delta(-1),
    delta(1.5), delta(Number.MAX_SAFE_INTEGER + 1), delta('0')]) {
    assert.throws(() => store.feed(input), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => store.feed(snapshot(1, 2)), { code: 'CONFLICT' });
  for (let i = 1; i <= 3; i++) store.observe(head(i));
  store.close();
  // Synthetic damage only. Reopening must not turn a gap into a fresh feed.
  const corrupt = new DatabaseSync(path);
  try {
    corrupt.exec('DELETE FROM events WHERE seq=2');
  } finally {
    corrupt.close();
  }
  assert.throws(() => open('existing'), { code: 'UNAVAILABLE' });
});

test('display uses only committed state, including live negatives, conflicts and observations', t => {
  const { open, head, key } = fixture(t);
  assert.throws(() => open('create', { displayRoots: true, feedKey: undefined }), { code: 'INVALID_INPUT' });
  const store = open('create', { displayRoots: true });
  const empty = createDisplayTree().root();
  function root(tip) {
    const { page, root } = store.displayFeed(delta(tip));
    assert.equal(page.tip, tip);
    assert.ok(!page.items.length && !page.more && !page.reset);
    return root;
  }
  const post = head(1);
  store.reconcile(key, 0, [post, post]);
  const first = root(1);
  assert.ok(first !== empty);
  store.observe(post);
  assert.ok(root(1) === first);
  store.reconcile(key, 1, [null, post]);
  assert.ok(root(2) === empty);
  store.reconcile(key, 2, [post, post]);
  assert.ok(root(3) !== empty && root(3) !== first);
  store.observe(head(1, { text: 'other' }));
  assert.ok(root(4) === empty);
  const next = head(2);
  store.reconcile(key, 4, [next, next]);
  assert.ok(root(5) !== empty);
  store.observe(head(3));
  store.reconcile(key, 5, [next, next]);
  assert.ok(root(6) === empty);
  store.observe(head(1, { action: 'withdraw' }));
  store.reconcile(key, 7, [next, next]);
  assert.ok(root(7) === empty);
});

test('a rolled-back cleanup preserves the root and a v8 cleanup advances it', t => {
  const { open, head, key } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = open('create', { displayRoots: true });
  const active = head(1, { expiresAt: now + 1 });
  store.reconcile(key, 0, [active, active]);
  const before = store.displayFeed(delta());
  now++;
  assert.throws(() => store.displayFeed(delta(3)), { code: 'CONFLICT' });
  now--;
  const after = store.displayFeed(delta(1));
  assert.ok(after.page.tip === 1 && before.root === after.root);
  now++;
  const changes = store.feed(delta(1));
  assert.equal(changes.items[0].kind, 'expired');
  assert.ok(store.displayFeed(delta(2)).root === createDisplayTree().root());
});

test('cold load includes all still-confirmed rows until their own expiry transaction', t => {
  const { open, head } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const old = open();
  for (let i = 0; i < 34; i++) {
    const post = head(1, { id: String(i), expiresAt: now + 1 });
    old.reconcile(post, 0, [post, post]);
  }
  const replica = createDisplayTree();
  replica.load([...old.feed(delta()).items, ...old.feed(delta(32)).items]);
  old.close();
  now++;
  const store = open('existing', { displayRoots: true });
  const first = store.displayFeed(delta(34));
  assert.equal(first.page.tip, 66);
  for (const item of first.page.items) replica.set(item);
  assert.ok(first.root === replica.root() && first.root !== createDisplayTree().root());
  const last = store.displayFeed(delta(66));
  assert.equal(last.page.tip, 68);
  assert.ok(last.root === createDisplayTree().root());
});

test('a failed cold tree rejects all v9 pages but leaves independent v7 and v8 work available', t => {
  const { open, head, path } = fixture(t);
  const old = open();
  const damaged = head(1, { id: 'damaged' });
  old.reconcile(damaged, 0, [damaged, damaged]);
  old.close();
  // Isolated file damage. G6 checks signatures when loading individual
  // records. G7 must not silently omit this one or serve an empty root.
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE states SET head='{}' WHERE id='damaged'");
  } finally {
    db.close();
  }
  const store = open('existing', { displayRoots: true });
  assert.throws(() => store.displayFeed(delta()), { code: 'UNAVAILABLE' });
  assert.equal(store.observe(head(1, { action: 'withdraw' })).kind, 'withdrawn');
  assert.equal(store.feed(delta(1)).items[0].kind, 'withdrawn');
  assert.throws(() => store.displayFeed(snapshot()), { code: 'UNAVAILABLE' });
});

test('a gap after the first staged item discards even the partially updated root', t => {
  const { open, head, path, signedPage } = fixture(t);
  const store = open();
  const { key } = signedPage(store, delta());
  store.close();
  const db = new DatabaseSync(path);
  try {
    const tracker = bindFeed(db, key, false, assert.ok).buildDisplay(pair);
    assert.ok(tracker.at(0) === createDisplayTree().root());
    // Feed only the derived index a broken sequence. It must never throw
    // into the already-committed writer and must not expose either root.
    tracker.committed([feedItem(1, 'confirmed', head(1)), feedItem(3, 'pending', head(2))]);
    for (const tip of [0, 1, 3]) assert.throws(() => tracker.at(tip));
    tracker.committed([feedItem(2, 'pending', head(2))]);
    assert.throws(() => tracker.at(2));
  } finally {
    db.close();
  }
});
