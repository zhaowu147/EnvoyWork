// G6 cross-process acceptance. All evidence comes through public operations.
// No fixture opens a service database or changes the shipped implementation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { load } from '../offline/sites.mjs';
import { challenge, counterexamples } from './protocol.mjs';
import { packages, sites } from './sites.mjs';

const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(75_000)]);
const started = performance.now();
let step = 'packages';
const report = {};
const term = 'inspectable';
const digest = text => createHash('sha256').update(text).digest('base64url');
const delta = after => ({ mode: 'delta', after, base: 0 });

async function until(condition) {
  const end = performance.now() + 8000;
  do {
    signal.throwIfAborted();
    if (await condition()) return;
    await delay(50, null, { signal });
  } while (performance.now() < end);
  assert.fail('NOT_SETTLED');
}

function sample(core, pair, visible) {
  const { owner, privateKey } = core.createOwner();
  const id = 'entry';
  const key = { pair, owner, id };
  const post = core.signPost({
    ...key, version: 1, action: 'publish', audience: 'public', contact: false,
    keywords: [], text: visible ? term : 'padding', expiresAt: null,
  }, privateKey);
  const withdrawal = core.signPost({ ...key, version: 2, action: 'withdraw' }, privateKey);
  // Compute the expected projection independently from the operator's feed.
  const token = digest(JSON.stringify([pair, owner, id]));
  const item = (seq, kind) => ({
    seq, kind, token, expiresAt: null, fingerprint: kind === 'confirmed' ? digest(post.signature) : null,
  });
  return { post, withdrawal, item, key, token, read: { owner, id }, head: core.toHead(post) };
}

async function submit(channel, record) {
  signal.throwIfAborted();
  const { owner, id, version, action } = record.body;
  const status = action === 'withdraw' ? 'withdrawn' : 'stored';
  assert.deepEqual(await channel.submit(record), { scope: 'local', owner, id, version, status });
}

async function stored(channel, row, withdrawn = false) {
  assert.deepEqual(await channel.read(row.read), {
    scope: 'local', status: withdrawn ? 'withdrawn' : 'active',
    record: withdrawn ? row.withdrawal : row.post,
  });
}

function progress(status, after, tip, ready) {
  assert.equal(status.after, after);
  assert.equal(status.tip, tip);
  assert.equal(status.ready, ready);
  if (ready) assert.ok(status.until > Date.now());
}

async function display(api, left, pin, originals) {
  let approvals = 0;
  const network = await api.joinNetwork(left.node, {
    witnesses: [{ ...pin, pair: left.pair }],
    allowNode(node) {
      if (node === pin.node) approvals++;
      return node === left.node || node === pin.node;
    },
  });
  const raw = await left.meshSearch({ terms: [term], limit: 5 });
  assert.equal(raw.records.length, originals.length);
  assert.ok(originals.every(row => raw.records.some(record => same(row.post, record))));
  return async expected => {
    for (const method of ['find', 'lookup']) {
      const before = approvals;
      const result = await network[method](method === 'find' ? { must: [[term]] } : { terms: [term] });
      assert.equal(result.node, left.node);
      assert.equal(result.cursor, null);
      assert.equal(result.status, expected.length === originals.length ? 'found'
        : expected.length ? 'partial' : 'unavailable');
      assert.equal(result.records.length, expected.length);
      assert.ok(expected.every(row => result.records.some(record => same(row.post, record))));
      assert.equal(result.evidence.length, expected.length);
      assert.ok(result.evidence.every(item => item.witnessed === true));
      assert.ok(approvals - before >= originals.length);
    }
  };
}

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant, counts } = packages();
  report.packages = counts;
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const { observeWitness, readWitness, refreshWitness } = await load(assistant, 'transport/witness.mjs');
  const { verifyFeed } = await load(server, 'core/feed.mjs');
  const { readFeed } = await load(server, 'transport/feed.mjs');
  const { openFeedReplica } = await load(server, 'sync/feed.mjs');
  using area = mkdtempDisposableSync('/tmp/ew116-feed-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();

  step = 'independent_protocol';
  report.protocol = await counterexamples(root, openFeedReplica);
  step = 'legacy';
  const fleet = await sites(stack, root, server, signal);
  const { a, b, relay } = fleet;
  const pair = core.pairId(a.node, b.node);
  const disabled = await fleet.legacy();
  const old = sample(core, pair, false);
  assert.equal(await observeWitness(disabled.pin, core.toHead(old.withdrawal)), true);
  assert.equal(await readWitness(disabled.pin, old.key), null);
  const rejected = await challenge({ ...disabled.pin, pair }, 0);
  assert.equal(rejected.status, 400);
  assert.deepEqual(rejected.signed, { error: 'INVALID_INPUT' });
  await disabled.stop();
  report.legacy = { v7Available: true, v8Rejected: true };

  step = 'protected_pair';
  const pin = await fleet.startWitness('create');
  assert.notEqual(pin.stamp, disabled.pin.stamp);
  const fixed = { ...pin, pair, key: fleet.key };
  const check = row => readWitness(pin, row.key);
  await fleet.startPair(pin);
  const left = await api.connectMeshNode(a.node);
  const right = await api.connectMeshNode(b.node);
  assert.ok(left.pair === pair && right.pair === pair);
  const path = join(root, 'subscriber.db');
  const open = mode => openFeedReplica({ path, mode, pin: fixed });
  let replica = open('create');
  stack.defer(() => replica.close());
  progress(await replica.step(), 0, 0, true);

  step = 'automatic';
  // Serial confirmation fixes the first 32 snapshot positions, including
  // one original whose state will move out of the second page.
  const rows = Array.from({ length: 35 }, (_, i) => sample(core, pair, i < 2 || i >= 33));
  const [observed, middle] = rows;
  const [tail, keep] = rows.slice(33);
  const visible = [observed, middle, tail, keep];
  for (const row of rows) {
    await submit(left, row.post);
    await until(async () => same(await check(row), row.head));
    await stored(right, row);
  }
  const base = 2 * rows.length;
  step = 'initial_replica';
  for (const after of [32, 64, base]) progress(await replica.step(), after, base, after === base);
  const initial = rows.map((row, i) => row.item(2 * i + 2, 'confirmed'));
  rows.forEach((row, i) => assert.deepEqual(replica.lookup(row.token), initial[i]));
  const first = await readFeed(fixed, { mode: 'snapshot', after: 0, base: 0 });
  assert.ok(first.more && first.base === base && first.next === 64);
  assert.deepEqual(first.items, initial.slice(0, 32));
  report.initial = { posts: rows.length, confirmed: initial.length, events: base, pages: 3 };

  step = 'isolate_replication';
  const before = relay.report().changes;
  relay.pauseChanges(true);
  // Drain any existing wait before submitting to B. A must actually attempt
  // the cut path, while ordinary reads and W's guarded reads keep working.
  await until(() => relay.report().changes > before && relay.report().waiting === 0);
  const query = await display(api, left, pin, visible);
  await query(visible);

  step = 'observed_only';
  assert.equal(await observeWitness(pin, core.toHead(observed.withdrawal)), true);
  await stored(left, observed);
  await stored(right, observed);
  assert.equal(await refreshWitness(pin, observed.key), null);
  assert.equal(await check(observed), null);

  step = 'one_sided';
  await submit(right, middle.withdrawal);
  await stored(left, middle);
  await stored(right, middle, true);
  assert.equal(await check(middle), null);
  // Check before asking W for any explicit dual read. A later refresh must
  // not be the source of the recorded veto.
  const observedPage = await readFeed(fixed, delta(base));
  assert.deepEqual(observedPage.items, [
    observed.item(base + 1, 'withdrawn'), middle.item(base + 2, 'withdrawn'),
  ]);
  assert.equal(await refreshWitness(pin, middle.key), null);
  for (const row of rows.slice(2, 33)) {
    await submit(right, row.withdrawal);
    await stored(left, row);
    await stored(right, row, true);
  }
  // The subscriber has not polled yet. The existing G5 checks must already
  // suppress both stale originals without consulting any batch progress.
  await query([tail, keep]);
  report.divergence = { witnessOnly: 1, bWithdrawals: 32, aStale: 32, blockedBeforePoll: 2 };

  step = 'missed_middle';
  const gap = base + 33;
  const later = await challenge(fixed, base + 32);
  assert.equal(later.status, 200);
  const page = verifyFeed(fixed, later.sent, later.signed);
  assert.deepEqual(page.items, [rows[32].item(gap, 'withdrawn')]);
  assert.throws(() => verifyFeed(fixed, { ...later.sent, after: base }, later.signed),
    { code: 'INVALID_RECORD' });
  assert.throws(() => verifyFeed(fixed, later.sent, later.signed, page.until), { code: 'INVALID_RECORD' });
  assert.throws(() => verifyFeed({ ...fixed, key: old.key.owner }, later.sent, later.signed),
    { code: 'INVALID_RECORD' });
  const suffix = await readFeed(fixed, delta(base));
  assert.ok(suffix.more && suffix.tip === gap);
  assert.deepEqual(suffix.items, rows.slice(0, 32).map((row, i) => row.item(base + i + 1, 'withdrawn')));
  progress(await replica.step(), base + 32, gap, false);
  assert.equal(replica.lookup(keep.token), null);
  progress(await replica.step(), gap, gap, true);
  for (const row of rows.slice(0, 33)) assert.equal(replica.lookup(row.token), null);
  assert.deepEqual(replica.lookup(keep.token), initial.at(-1));
  report.middle = {
    wrongStartRejected: true, expiredRejected: true, wrongKeyRejected: true,
    partialWithheld: true, recovered: 33,
  };

  step = 'snapshot_during_change';
  const last = await readFeed(fixed, { mode: 'snapshot', after: first.next, base: first.base });
  assert.ok(!last.more && last.next === base && last.tip === gap);
  assert.deepEqual(last.items, initial.slice(33));
  const rebuilt = new Map([...first.items, ...last.items].map(item => [item.token, item]));
  assert.equal(rebuilt.has(rows[32].token), false);
  for (const item of [...suffix.items, ...page.items]) rebuilt.set(item.token, item);
  assert.equal(rebuilt.size, rows.length);
  rows.slice(0, 33).forEach((row, i) =>
    assert.deepEqual(rebuilt.get(row.token), row.item(base + i + 1, 'withdrawn')));
  report.snapshot = { signedPages: 2, movedOut: 1, afterDelta: rebuilt.size };

  step = 'missed_tail';
  await submit(right, tail.withdrawal);
  await stored(right, tail, true);
  await stored(left, tail);
  assert.equal(await check(tail), null);
  await query([keep]);
  await fleet.stopWitness();
  step = 'disconnected';
  await assert.rejects(replica.step(), { code: 'UNAVAILABLE' });
  progress(replica.status(), gap, gap, false);
  assert.equal(replica.lookup(keep.token), null);
  await assert.rejects(right.submit(keep.withdrawal), { code: 'UNAVAILABLE' });
  await stored(right, keep);
  await query([]);
  report.outage = { subscriptionPaused: true, writeRejected: true, displayBlocked: 2 };

  step = 'quiet_recovery';
  assert.deepEqual(await fleet.startWitness('existing'), pin);
  // No new writes, pushes or refresh after restart. The unchanged cursor
  // alone must find the one missed event, even though it is the final event.
  const tip = gap + 1;
  progress(await replica.step(), tip, tip, true);
  assert.equal(replica.lookup(tail.token), null);
  assert.deepEqual(replica.lookup(keep.token), initial.at(-1));
  const missed = await readFeed(fixed, delta(gap));
  assert.deepEqual(missed.items, [tail.item(tip, 'withdrawn')]);
  const quiet = await readFeed(fixed, delta(tip));
  assert.ok(quiet.tip === tip && quiet.next === tip && !quiet.more && !quiet.reset);
  assert.deepEqual(quiet.items, []);
  assert.notEqual(quiet.nonce, missed.nonce);
  await stored(left, tail);
  await (await display(api, left, pin, visible))([keep]);
  report.tail = { missed: 1, laterEvents: 0, recovered: 1, emptyPage: true, staleRejected: 3 };

  step = 'replica_reopen';
  replica.close();
  replica = open('existing');
  progress(replica.status(), tip, tip, false);
  assert.equal(replica.lookup(keep.token), null);
  progress(await replica.step(), tip, tip, true);
  assert.deepEqual(replica.lookup(keep.token), initial.at(-1));
  for (const row of rows.slice(0, 34)) assert.equal(replica.lookup(row.token), null);

  step = 'replication_recovery';
  relay.pauseChanges(false);
  await until(async () => same((await left.read(tail.read)).record, tail.withdrawal));
  for (const row of rows.slice(1, 34)) await stored(left, row, true);
  await stored(left, observed);
  assert.equal(await refreshWitness(pin, observed.key), null);
  assert.equal(await check(middle), null);
  assert.equal(await check(tail), null);
  assert.deepEqual(await check(keep), keep.head);
  progress(await replica.step(), tip, tip, true);
  report.restored = { reopenedPaused: true, caughtUpA: 33, duplicateEvents: 0, tip };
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
