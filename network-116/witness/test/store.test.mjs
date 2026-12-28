import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { openStore } from '../store.mjs';

const a = 'http://127.0.0.1:18001';
const b = 'http://127.0.0.1:18002';
const node = 'http://127.0.0.1:18003';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ew-witness-'));
  const path = join(root, 'new store.sqlite');
  let current;
  t.after(() => {
    try { current?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  function open(mode = 'create', options = {}) {
    current = openStore({ path, node, a, b, mode, ...options });
    return current;
  }
  function restart() {
    current.close();
    return open('existing');
  }
  const { owner, privateKey } = createOwner();
  const key = { owner, pair: pairId(a, b), id: 'sample' };
  function head(version, options = {}) {
    const body = options.action === 'withdraw' ? {} : {
      action: 'publish', text: 'sample', keywords: [], audience: 'public',
      contact: false, expiresAt: null,
    };
    return toHead(signPost({ ...key, ...body, version, ...options }, privateKey));
  }
  return { open, restart, head, key, path };
}

function refresh(store, key, left, right) {
  return store.reconcile(key, store.snapshot(key).revision, [left, right]);
}

test('historical confirmation needs matching live replies and survives reopening', t => {
  const { open, restart, head, key } = fixture(t);
  let s = open();
  const first = head(1);
  assert.equal(s.snapshot(key).revision, 0);
  assert.ok(refresh(s, key, first, null) === null);
  assert.ok(refresh(s, key, undefined, first) === null);
  assert.ok(s.check(key) === null);
  assert.ok(refresh(s, key, first, first)?.signature === first.signature);
  const stamp = s.stamp;
  s = restart();
  assert.ok(s.stamp === stamp && s.check(key)?.signature === first.signature);
  assert.ok(refresh(s, key, head(2), undefined) === null);
  assert.ok(s.check(key) === null);
  assert.ok(refresh(s, key, first, first) === null);
});

test('a late reply cannot confirm across a write, conflict or terminal withdrawal', t => {
  const { open, restart, head, key } = fixture(t);
  let s = open();
  const first = head(1);
  const next = head(2);
  const higher = head(4);
  s.observe(first);
  assert.ok(s.check(key) === null);
  const { revision } = s.snapshot(key);
  s.observe(next);
  assert.ok(s.reconcile(key, revision, [next, next]) === null);
  assert.ok(s.check(key) === null);
  assert.ok(refresh(s, key, next, next)?.signature === next.signature);
  const confirmed = s.snapshot(key).revision;
  s.observe(first);
  s.observe(next);
  assert.equal(s.snapshot(key).revision, confirmed);
  assert.ok(s.check(key)?.signature === next.signature);
  s.observe(head(2, { text: 'different' }));
  assert.ok(s.check(key) === null);
  s = restart();
  assert.ok(refresh(s, key, next, next) === null);
  s.observe(higher);
  assert.ok(refresh(s, key, higher, higher)?.signature === higher.signature);
  s.observe(head(1, { action: 'withdraw' }));
  assert.ok(s.check(key) === null);
  s = restart();
  const later = head(5);
  s.observe(later);
  assert.ok(refresh(s, key, later, later) === null);
  assert.ok(s.check(key) === null);
});

test('expiry is inclusive and persisted across clock rollback', t => {
  const { open, restart, head, key } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let s = open();
  const first = head(1, { expiresAt: now + 1000 });
  assert.ok(refresh(s, key, first, first)?.signature === first.signature);
  now += 1000;
  assert.ok(s.check(key) === null);
  now -= 1000;
  s = restart();
  s.observe(first);
  assert.ok(refresh(s, key, first, first) === null);
  assert.ok(s.check(key) === null);
});

test('invalid evidence cannot move the floor', t => {
  const { open, head, key } = fixture(t);
  const s = open();
  const first = head(1);
  refresh(s, key, first, first);
  assert.throws(() => s.observe({ ...first, version: 2 }));
  assert.throws(() => s.observe(head(3, { pair: pairId(a, node) })));
  assert.ok(s.check(key)?.signature === first.signature);
});

test('existing never provisions, replaces, shares or silently rebinds storage', t => {
  const { open, path, key } = fixture(t);
  assert.throws(() => open('existing'));
  assert.ok(!existsSync(path));
  for (const contents of ['', 'unrelated']) {
    writeFileSync(path, contents, { mode: 0o600 });
    assert.throws(() => open('existing'));
    assert.throws(() => open('create'));
    rmSync(path);
  }
  const s = open();
  const stamp = s.stamp;
  assert.throws(() => open('existing'));
  s.close();
  assert.throws(() => open('create'));
  const other = 'http://127.0.0.1:18004';
  assert.throws(() => open('existing', { node: other }));
  assert.throws(() => open('existing', { a: other }));
  const live = open('existing');
  const moved = path + '.moved';
  renameSync(path, moved);
  assert.throws(() => live.check(key), { code: 'UNAVAILABLE' });
  assert.throws(() => open('existing'));
  assert.ok(!existsSync(path));
  live.close();
  renameSync(moved, path);
  assert.ok(open('existing').stamp === stamp);
});
