import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createDisplayTree, verifyProof } from '../../core/display.mjs';
import { feedItem } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openDisplay, openDisplays } from '../display.mjs';
import { openReplicaStore } from '../feed-store.mjs';
import { delta, random, source, until } from './displays-fixture.mjs';

const existing = group => ({ ...group, mode: 'existing' });
const confirmed = (seq, record) => feedItem(seq, 'confirmed', toHead(record));
const root = items => {
  const tree = createDisplayTree();
  tree.load(items);
  return tree.root();
};

async function setup(stack, count) {
  const dir = mkdtempSync(join(tmpdir(), 'ew-groups-'));
  stack.defer(() => rmSync(dir, { recursive: true, force: true }));
  const sources = [];
  for (let i = 0; i < count; i++) sources.push(await source(stack));
  const groups = sources.map(({ pin }, i) => ({ mode: 'create', path: join(dir, 'group' + i), pin }));
  const { owner, privateKey } = createOwner();
  const posts = groups.map(({ pin }) => signPost({
    owner, id: 'same', pair: pin.pair, version: 1, action: 'publish', audience: 'public',
    contact: false, expiresAt: null, keywords: [], text: 'synthetic',
  }, privateKey));
  function withdrawal(i, seq) {
    const record = signPost({
      owner, id: 'same', pair: groups[i].pin.pair, version: 2, action: 'withdraw',
    }, privateKey);
    return feedItem(seq, 'withdrawn', toHead(record));
  }
  return { groups, sources, posts, withdrawal };
}

function running(stack, groups) {
  const display = openDisplays(groups);
  stack.defer(display.close);
  const worker = display.start();
  stack.defer(worker.stop);
  return { ...display, stop: worker.stop };
}

test('bad group sets refuse before opening files, a later storage error releases earlier bindings', async () => {
  await using stack = new AsyncDisposableStack();
  const { groups: [a, b], sources } = await setup(stack, 2);
  for (const bad of [
    null, [], Array(9).fill(a), [a, , b], [a, { ...b, extra: 1 }],
    [a, { ...b, mode: 'new' }], [a, { ...b, path: a.path + '.116-lock' }],
    [a, { ...b, path: a.path + '/../group0' }],
    [a, { ...b, pin: { ...b.pin, pair: a.pin.pair } }],
    [a, { ...b, pin: { ...b.pin, node: a.pin.node } }],
    [a, { ...b, pin: { ...b.pin, key: '' } }],
  ]) assert.throws(() => openDisplays(bad), { code: 'INVALID_INPUT' });
  assert.ok(!existsSync(a.path) && !existsSync(b.path));
  assert.throws(() => openDisplays([a, existing(b)]), { code: 'UNAVAILABLE' });
  assert.ok(existsSync(a.path) && !existsSync(b.path));
  openDisplays([existing(a), b]).close();
  const wrong = { ...existing(b), pin: { ...b.pin, stamp: random(16) } };
  assert.throws(() => openDisplays([existing(a), wrong]), { code: 'UNAVAILABLE' });
  symlinkSync(a.path, b.path + '-alias');
  assert.throws(() => openDisplays([existing(a), { ...existing(b), path: b.path + '-alias' }]));
  openDisplay(existing(a)).close();
  openDisplays([existing(b), existing(a)]).close();
  assert.ok(sources.every(s => s.calls === 0));
});

test('one snapshot stalls at its cutover, another source recovers, the healthy tip is unchanged', async () => {
  await using stack = new AsyncDisposableStack();
  const { groups, sources, posts, withdrawal } = await setup(stack, 3);
  const [rebuild, retry, healthy] = sources;
  const tip = 70_000;
  const withdrawn = withdrawal(0, tip);
  const release = Promise.withResolvers();
  rebuild.respond = q => {
    if (q.mode === 'snapshot') {
      return { data: { base: tip, next: tip, tip, reset: false, more: false, items: [withdrawn] } };
    }
    if (q.after === 0) return { data: { ...delta(0, [], tip), more: false, reset: true } };
    assert.equal(q.after, tip);
    return release.promise;
  };
  const recovered = [confirmed(1, posts[1])];
  const stable = [confirmed(1, posts[2])];
  const resume = Promise.withResolvers();
  retry.respond = () => retry.calls === 1 ? null : resume.promise;
  healthy.respond = () => ({ data: delta(0, stable), root: root(stable) });
  const { stats, proof, stop } = running(stack, groups);
  try {
    await until(() => rebuild.calls === 3 && retry.calls === 2 && stats().ready === 1);
    assert.deepEqual(stats(), {
      groups: 3, ready: 1, failed: 1, catchingUp: 1, polls: 6, failures: 1,
      proved: 0, missing: 0, blocked: 0,
    });
    assert.ok(proof(posts[0]) === false && proof(posts[1]) === null);
    const first = proof(posts[2]);
    assert.equal(verifyProof(healthy.pin, posts[2], first).tip, 1);
    resume.resolve({ data: delta(0, recovered), root: root(recovered) });
    await until(() => stats().ready === 2);
    assert.equal(verifyProof(retry.pin, posts[1], proof(posts[1])).tip, 1);
    assert.ok(proof(posts[0]) === false);
    release.resolve({ data: delta(tip, []), root: root([]) });
    await until(() => stats().ready === 3);
    assert.ok(proof(posts[0]) === false);
    assert.ok(first.seal.signature === proof(posts[2]).seal.signature);
    const expected = {
      groups: 3, ready: 3, failed: 0, catchingUp: 0, polls: 6, failures: 1,
      proved: 3, missing: 1, blocked: 3,
    };
    assert.deepEqual(stats(), expected);
    stats().ready = 0;
    assert.deepEqual(stats(), expected);
    assert.deepEqual(sources.map(s => s.calls), [3, 2, 1]);
  } finally {
    resume.resolve(null);
    release.resolve(null);
    await stop();
  }
  assert.ok(proof(posts[0]) === false && proof(posts[2]) === null);
});

test('independent signed lifetimes and a conflicting root never lend or revoke another group’s time', async t => {
  await using stack = new AsyncDisposableStack();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { groups, sources, posts } = await setup(stack, 3);
  for (const [i, s] of sources.entries()) {
    const items = [confirmed(1, posts[i])];
    s.respond = () => ({ data: delta(0, items), at: i === 0 ? now - 29_000 : now, root: i === 1 ? random(32) : root(items) });
  }
  const { stats, proof } = running(stack, groups);
  await until(() => stats().ready === 2 && stats().failed === 1);
  assert.ok(proof(posts[0]) && proof(posts[1]) === null && proof(posts[2]));
  t.mock.timers.setTime(now + 1000);
  assert.ok(proof(posts[0]) === null && proof(posts[1]) === null);
  assert.equal(verifyProof(sources[2].pin, posts[2], proof(posts[2])).until, now + 30_000);
  assert.equal(stats().ready, 1);
  assert.equal(stats().failed, 2);
});

function seedSparse(group, rows) {
  const store = openReplicaStore(group.path, 'create', group.pin, true);
  const tip = rows.at(-1).seq;
  const apply = page => store.apply({ at: Date.now(), tip, ...page }, Date.now);
  try {
    store.remember(tip);
    apply({ reset: true });
    for (let i = 0; i < rows.length; i += 32) {
      const items = rows.slice(i, i + 32);
      const next = items.at(-1).seq;
      apply({ items, next, base: tip, more: next < tip });
    }
    apply(delta(tip, []));
  } finally {
    store.close(Date.now());
  }
  return tip;
}

test('tree overflow during a commit and cold reload preserves vetoes and seven independent views', async () => {
  await using stack = new AsyncDisposableStack();
  const { groups, sources, posts, withdrawal } = await setup(stack, 8);
  const { owner, privateKey } = createOwner();
  const current = signPost({ ...posts[0].body, owner }, privateKey);
  // 6,402 sparse confirmations occupy 262,492 nodes. Contiguous additions
  // cross 262,500 in this page, before the final veto in the transaction.
  const point = seq => ({ seq, kind: 'confirmed', token: random(32), fingerprint: random(32), expiresAt: null });
  const rows = Array.from({ length: 6402 }, (_, i) => point((i + 1) * 2 ** 39));
  rows[0] = confirmed(rows[0].seq, current);
  const tip = seedSparse(groups[0], rows);
  const changes = Array.from({ length: 31 }, (_, i) => point(tip + 1 + i));
  changes.push(withdrawal(0, tip + 32));
  const largeRoot = root([...rows, ...changes]);
  sources[0].respond = ({ after }) => ({
    data: delta(after, after === tip ? changes : []), root: largeRoot,
  });
  for (let i = 1; i < sources.length; i++) {
    const items = [confirmed(1, posts[i])];
    sources[i].respond = ({ after }) => ({ data: delta(after, items.slice(after)), root: root(items) });
  }
  for (const cold of [false, true]) {
    await using active = new AsyncDisposableStack();
    const inputs = groups.map((g, i) => cold || i === 0 ? existing(g) : g);
    const display = running(active, inputs);
    await until(() => display.stats().ready === 7 && display.proof(posts[0]) === false);
    assert.equal(display.stats().failed, 1);
    assert.equal(display.stats().failures, cold ? 0 : 1);
    assert.ok(display.proof(current) === null);
    for (let i = 1; i < sources.length; i++) {
      assert.equal(verifyProof(sources[i].pin, posts[i], display.proof(posts[i])).tip, 1);
    }
  }
  // With enough room, the original group can authenticate an empty tail
  // and issue from the same persisted data, without clearing the veto.
  const single = running(stack, [existing(groups[0])]);
  await until(() => single.stats().ready === 1);
  assert.ok(single.proof(posts[0]) === false);
  assert.equal(verifyProof(sources[0].pin, current, single.proof(current)).tip, tip + 32);
});

test('eight silent sources occupy one step each, shutdown waits for only one deadline',
  { timeout: 12_000 }, async t => {
    await using stack = new AsyncDisposableStack();
    const { groups, sources } = await setup(stack, 8);
    for (const s of sources) s.respond = () => undefined;
    const display = running(stack, groups);
    await until(() => sources.every(s => s.calls === 1));
    assert.equal(display.stats().catchingUp, 8);
    assert.equal(display.stats().polls, 8);
    const started = performance.now();
    const done = display.stop();
    assert.throws(display.close, { code: 'CONFLICT' });
    await Promise.all([done, display.stop()]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 7500);
    assert.equal(display.stats().ready, 0);
    assert.equal(display.stats().failures, 8);
    assert.ok(sources.every(s => s.calls === 1));
    display.close();
    openDisplays(groups.map(existing)).close();
    t.diagnostic('eight pending steps, shutdown milliseconds ' + Math.round(elapsed));
  });
