// Optional, intentionally outside node --test. No threshold override, direct
// SQL or substitute responder. Only the churn key uses synthetic dual reads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { load } from '../offline/sites.mjs';
import { packages, sites } from './sites.mjs';

const limit = 65_536;
const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180_000)]);
const started = performance.now();
const report = {};
let step = 'packages';
const delta = after => ({ mode: 'delta', after, base: 0 });
const digest = data => createHash('sha256').update(data).digest('base64url');

function author(core, pair) {
  const { owner, privateKey } = core.createOwner();
  const id = 'example';
  const key = { owner, id, pair };
  const post = core.signPost({
    ...key, action: 'publish', version: 1, audience: 'public', text: 'recovery',
    contact: false, expiresAt: null, keywords: [],
  }, privateKey);
  const withdrawal = core.signPost({ ...key, action: 'withdraw', version: 2 }, privateKey);
  return {
    key, post, head: core.toHead(post), stop: core.toHead(withdrawal),
    token: digest(JSON.stringify([pair, owner, id])),
  };
}

async function confirmed(left, check, row) {
  const { owner, id } = row.key;
  assert.deepEqual(await left.submit(row.post), { scope: 'local', owner, id, version: 1, status: 'stored' });
  const end = performance.now() + 8000;
  while (!same(await check(row), row.head)) {
    assert.ok(performance.now() < end);
    await delay(50, null, { signal });
  }
}

// Follow witness/test/feed-store-limit.mjs. Each reconcile commits one
// verified transition, alternating between confirmation and a live absence.
async function truncate(store, row, after) {
  const began = performance.now();
  assert.equal(store.observe(row.head).kind, 'pending');
  for (let revision = 1; revision <= limit; revision++) {
    if (revision % 256 === 0) await yieldTurn(null, { signal });
    const confirm = revision % 2 === 1;
    const evidence = confirm ? [row.head, row.head] : [null, null];
    assert.deepEqual(store.reconcile(row.key, revision, evidence), confirm ? row.head : null);
    if (revision === limit - 1) {
      const page = store.feed(delta(after));
      assert.ok(!page.reset && page.tip === after + limit && page.items[0].seq === after + 1);
    }
  }
  const cut = store.feed(delta(after));
  assert.deepEqual(cut, {
    base: 0, tip: after + limit + 1, next: after, more: false, reset: true, items: [],
  });
  // Keep the churn key terminal so no automatic job can move the baseline.
  assert.equal(store.observe(row.stop).kind, 'withdrawn');
  report.storage = {
    transitions: limit + 2, lastReadableLag: limit, resetLag: limit + 1,
    elapsedMs: Math.round(performance.now() - began),
  };
  return cut.tip + 1;
}

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant } = packages();
  const { openStore } = await load(server, 'witness/store.mjs');
  const { openFeedReplica } = await load(server, 'sync/feed.mjs');
  const { readFeed } = await load(server, 'transport/feed.mjs');
  const { observeWitness, readWitness, refreshWitness } = await load(assistant, 'transport/witness.mjs');
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  using area = mkdtempDisposableSync('/tmp/ew116-retention-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();
  step = 'start';
  const fleet = await sites(stack, root, server, signal);
  const { a, b } = fleet;
  // Release the fleet's reserved port. The empty unconfigured store is
  // separate and never used as the source of any signed feed data.
  await (await fleet.legacy()).stop();
  const pin = await fleet.startWitness('create');
  const pair = core.pairId(a.node, b.node);
  const fixed = { ...pin, pair, key: fleet.key };
  await fleet.startPair(pin);
  const left = await api.connectMeshNode(a.node);
  const right = await api.connectMeshNode(b.node);
  const check = row => readWitness(pin, row.key);
  const observe = async head => assert.equal(await observeWitness(pin, head), true);
  const fresh = () => author(core, pair);
  const early = fresh();
  const control = fresh();
  const late = fresh();
  const churn = fresh();
  const closed = Array.from({ length: 31 }, fresh);
  step = 'initial_confirmations';
  await confirmed(left, check, early);
  await confirmed(left, check, control);
  for (const row of closed) await observe(row.stop);
  await confirmed(left, check, late);

  step = 'old_checkpoint';
  const after = 37; // Three pending/confirmed pairs plus 31 withdrawals.
  const path = join(root, 'subscriber.db');
  const open = mode => openFeedReplica({ path, mode, pin: fixed });
  let replica = open('create');
  stack.defer(() => replica.close());
  const paused = (status, tip) => {
    assert.ok(!status.ready && status.after === after && status.tip === tip);
    for (const row of [early, control, late]) assert.equal(replica.lookup(row.token), null);
  };
  const firstStep = await replica.step();
  assert.ok(!firstStep.ready && firstStep.after === 32 && firstStep.tip === after);
  const previous = await replica.step();
  assert.ok(previous.ready && previous.after === after && previous.tip === after);
  for (const row of [early, control, late]) {
    assert.equal(replica.lookup(row.token).fingerprint, digest(row.post.signature));
  }
  const keep = replica.lookup(control.token);
  replica.close();
  await fleet.stopWitness();
  report.initial = { after, confirmed: 3, withdrawn: closed.length };

  step = 'truncate';
  const db = join(root, 'enabled', 'witness.db');
  const store = openStore({
    path: db, node: pin.node, a: a.node, b: b.node, mode: 'existing', feedKey: fixed.key,
  });
  let base;
  try {
    assert.ok(store.stamp === pin.stamp && store.pair === pair);
    base = await truncate(store, churn, after);
  } finally {
    store.close();
  }
  report.storage.fileBytes = statSync(db).size;

  step = 'same_witness';
  assert.deepEqual(await fleet.startWitness('existing'), pin);
  const read = cursor => readFeed(fixed, cursor);
  const reset = await read(delta(after));
  assert.ok(reset.reset && !reset.more && reset.next === after && reset.tip === base && !reset.items.length);
  replica = open('existing');
  paused(replica.status(), after);
  paused(await replica.step(), base);

  step = 'snapshot_first';
  const first = await read({ mode: 'snapshot', base: 0, after: 0 });
  assert.ok(first.base === base && first.more && first.items.length === 32);
  assert.deepEqual(first.items.map(item => item.token),
    [early, control, ...closed.slice(0, 30)].map(row => row.token));
  paused(await replica.step(), base);
  step = 'withdraw_between_pages';
  await observe(early.stop);
  await observe(late.stop);
  const tip = base + 2;
  replica.close();

  step = 'snapshot_resume';
  replica = open('existing');
  paused(replica.status(), base);
  const second = await read({ mode: 'snapshot', base, after: first.next });
  assert.ok(!second.more && second.next === base && second.tip === tip && second.base === base);
  assert.deepEqual(second.items.map(item => item.token), [closed.at(-1).token, churn.token]);
  paused(await replica.step(), tip);
  replica.close();
  report.snapshot = {
    reset: true, base, first: first.items.length, last: second.items.length,
    stagedThenWithdrawn: 1, movedOut: 1,
  };

  step = 'catchup_resume';
  replica = open('existing');
  paused(replica.status(), tip);
  const suffix = await read(delta(base));
  assert.ok(!suffix.reset && !suffix.more && suffix.next === tip && suffix.tip === tip);
  assert.deepEqual(suffix.items, [early, late].map((row, i) => ({
    seq: base + i + 1, kind: 'withdrawn', token: row.token, fingerprint: null, expiresAt: null,
  })));
  const verify = status => {
    assert.ok(status.ready && status.after === tip && status.tip === tip);
    for (const row of [early, late, ...closed, churn]) assert.equal(replica.lookup(row.token), null);
    assert.deepEqual(replica.lookup(control.token), keep);
  };
  verify(await replica.step());
  step = 'late_confirmation';
  for (const row of [early, late]) {
    for (const channel of [left, right]) {
      const { id, owner } = row.key;
      assert.deepEqual(await channel.read({ owner, id }),
        { status: 'active', scope: 'local', record: row.post });
    }
    await observe(row.head);
    assert.equal(await refreshWitness(pin, row.key), null);
    assert.equal(await check(row), null);
  }
  assert.deepEqual(await check(control), control.head);
  verify(await replica.step());
  report.recovery = {
    resumedDuringRebuild: 2, applied: suffix.items.length, tip,
    blocked: closed.length + 3, retained: 1, staleDualReadsRejected: 2,
  };
  step = 'shutdown';
}

try {
  await run();
  signal.throwIfAborted();
  console.log(JSON.stringify({ passed: true, elapsedMs: Math.round(performance.now() - started), ...report }));
} catch {
  console.log(JSON.stringify({ passed: false, step, ...report }));
  process.exitCode = 1;
}
