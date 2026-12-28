// All writes use the public protocol. Only read replication counters after
// both old processes have exited, before either original enables protection.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { backfill, load, packages, service } from './sites.mjs';
import { cold, fingerprint, reader, words } from './reader.mjs';

const signal = AbortSignal.any([AbortSignal.timeout(90_000), interrupt()]);
let step = 'packages';
const report = {};

function interrupt() {
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort());
  return controller.signal;
}

async function until(condition) {
  const end = performance.now() + 8_000;
  do {
    signal.throwIfAborted();
    if (await condition()) return;
    await delay(100, null, { signal });
  } while (performance.now() < end);
  assert.fail('TIMEOUT');
}

// The signatures are made by the respective old and new releases. A
// publisher never re-signs a historical post to pass the new check.
function author(core, pair, available) {
  const { owner, privateKey } = core.createOwner();
  const key = { owner, id: 'sample', pair };
  function post(version, id = key.id) {
    const text = [words.all, available ? words.five : words.blocked, version].join(' ');
    return core.signPost({
      ...key, id, version, action: 'publish', audience: 'public', contact: false,
      keywords: [], text, expiresAt: null,
    }, privateKey);
  }
  return {
    first: post(1), edit: () => post(2), another: () => post(1, 'another'),
    withdraw: () => core.signPost({ ...key, action: 'withdraw', version: 2 }, privateKey),
  };
}

// The G3 stores use exclusive locks. Looking only at a successful B read
// races the reverse feed: A may not yet have checkpointed B's copy of it.
function checkpoint(root, site) {
  const db = new DatabaseSync(join(root, site, 'posts.db'), { readOnly: true });
  try {
    const { epoch } = db.prepare('SELECT epoch FROM pairing WHERE singleton=1').get();
    assert.ok(epoch);
    const lanes = db.prepare('SELECT lane, issued, epoch, after FROM lanes ORDER BY lane').all();
    assert.deepEqual(lanes.map(row => [row.lane, row.issued]), [['state', 2], ['withdraw', 0]]);
    return { epoch, lanes };
  } finally {
    db.close();
  }
}

async function settleOld(root, old, a, b) {
  for (let round = 1; round <= 3; round++) {
    if (round > 1) {
      await a.start(old, { peer: b, existing: true });
      await b.start(old, { peer: a, existing: true });
    }
    await delay(250 * round, null, { signal });
    await Promise.all([a.stop(), b.stop()]);
    const left = checkpoint(root, 'a');
    const right = checkpoint(root, 'b');
    assert.notEqual(left.epoch, right.epoch);
    const caughtUp = (site, peer) => site.lanes.every((row, i) =>
      row.epoch === peer.epoch && row.after === peer.lanes[i].issued);
    if (caughtUp(left, right) && caughtUp(right, left)) {
      return { rounds: round, stateEach: 2, withdrawEach: 0, verifiedDirections: 2 };
    }
  }
  assert.fail('CHECKPOINT');
}

function key({ body: { pair, owner, id } }) {
  return { pair, owner, id };
}

async function submit(channel, record) {
  const { owner, id, version, action } = record.body;
  const status = action === 'withdraw' ? 'withdrawn' : 'stored';
  assert.deepEqual(await channel.submit(record), { scope: 'local', owner, id, version, status });
}

async function stored(channel, record) {
  const { owner, id, action } = record.body;
  const reply = await channel.read({ owner, id });
  return reply.scope === 'local' && reply.status === (action === 'withdraw' ? 'withdrawn' : 'active')
    && same(reply.record, record);
}

async function indexed(channel, records) {
  const result = await channel.meshSearch({ terms: [words.all], limit: 10 });
  return result.cursor === null && result.records.length === records.length
    && records.every(expected => result.records.some(actual => same(actual, expected)));
}

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  using space = mkdtempDisposableSync('/tmp/ew116-offline-');
  const root = realpathSync(space.path);
  await using stack = new AsyncDisposableStack();
  const { server, assistant, old, builds } = packages(root);
  report.builds = builds;
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const legacy = await load(old, 'core/index.mjs');
  const { readWitness, refreshWitness, readGuarded } = await load(assistant, 'transport/witness.mjs');
  const open = name => service(stack, root, name, signal);
  const a = await open('a');
  const b = await open('b');
  const index = await open('index');
  const w = await open('w');
  const pair = core.pairId(a.node, b.node);
  const connect = site => api.connectMeshNode(site.node);
  const both = async () => Promise.all([connect(a), connect(b)]);
  const stopPair = () => Promise.all([a.stop(), b.stop()]);

  step = 'historical';
  await a.start(old, { peer: b });
  await b.start(old, { peer: a });
  const [oldA, oldB] = await both();
  const historical = author(legacy, pair, true).first;
  const unchecked = author(legacy, pair, false).first;
  for (const record of [historical, unchecked]) {
    await submit(oldA, record);
    await until(() => stored(oldB, record));
  }
  step = 'historical_checkpoints';
  report.checkpoints = await settleOld(root, old, a, b);

  step = 'bind';
  const pin = await w.witness(server, a, b, 'create');
  const check = record => readWitness(pin, key(record));
  const refresh = record => refreshWitness(pin, key(record));
  const matches = async record => same(await check(record), core.toHead(record));
  async function restartPair() {
    await a.start(server, { peer: b, pin, existing: true });
    await b.start(server, { peer: a, pin, existing: true });
    const [left, right] = await both();
    assert.equal(left.card.body.key, oldA.card.body.key);
    assert.equal(right.card.body.key, oldB.card.body.key);
    assert.notEqual(left.card.body.key, right.card.body.key);
    return [left, right];
  }
  const [first, second] = await restartPair();
  for (const record of [historical, unchecked]) {
    assert.ok(await stored(first, record) && await stored(second, record));
    assert.equal(await check(record), null);
  }
  step = 'historical_refresh';
  assert.deepEqual(await refresh(historical), core.toHead(historical));
  assert.ok(await matches(historical));
  assert.equal(await check(unchecked), null);
  report.history = { carried: 2, explicitlyVerified: 1, withheld: 1 };

  step = 'automatic';
  await index.start(server, { neighbor: a });
  const collecting = await connect(index);
  const posts = Array.from({ length: 6 }, (_, i) => author(core, pair, i < 4));
  const [fresh, updated, third, fourth, obsolete, removed] = posts;
  for (const { first: record } of posts) {
    await submit(first, record);
    await until(() => matches(record));
    assert.ok(await stored(second, record));
  }
  const current = updated.edit();
  await submit(first, current);
  await until(() => matches(current));
  const five = [historical, fresh.first, current, third.first, fourth.first];
  const snapshot = [...five, unchecked, obsolete.first, removed.first];
  await until(() => indexed(collecting, snapshot));
  await index.stop();
  report.automatic = { newPosts: 6, edit: 1 };

  step = 'write_without_witness';
  await w.stop();
  const extra = fresh.another();
  const edit = obsolete.edit();
  const withdrawal = removed.withdraw();
  for (const change of [extra, edit, withdrawal]) {
    await assert.rejects(first.submit(change), { code: 'UNAVAILABLE' });
  }
  for (const channel of [first, second]) {
    const { owner, id } = extra.body;
    assert.deepEqual(await channel.read({ owner, id }), { scope: 'local', status: 'missing', record: null });
  }
  for (const record of [obsolete.first, removed.first]) {
    assert.ok(await stored(first, record) && await stored(second, record));
  }
  assert.deepEqual(await w.witness(server, a, b, 'existing'), pin);
  assert.equal(await check(extra), null);
  for (const record of [obsolete.first, removed.first]) assert.ok(await matches(record));
  report.rejectedWrites = 3;

  step = 'incomplete_refresh';
  await b.stop();
  await submit(first, edit);
  assert.ok(await stored(first, edit));
  assert.deepEqual(await readGuarded(a.node, pin, key(edit)), core.toHead(edit));
  assert.equal(await check(edit), null);
  await assert.rejects(refresh(edit), { code: 'UNAVAILABLE' });
  assert.equal(await check(edit), null);

  step = 'original_catchup';
  await b.start(server, { peer: a, pin, existing: true });
  const back = await connect(b);
  assert.equal(back.card.body.key, oldB.card.body.key);
  step = 'catchup_edit';
  await until(() => stored(back, edit));
  step = 'catchup_confirm';
  await until(() => matches(edit));
  report.interrupted = { refreshRejected: 1, singleWithheld: 1, confirmedAfterCatchup: 1 };
  step = 'withdraw';
  await submit(first, withdrawal);
  step = 'catchup_withdraw';
  await until(() => stored(back, withdrawal));
  step = 'withdraw_check';
  assert.equal(await check(withdrawal), null);
  step = 'untouched_check';
  assert.equal(await check(unchecked), null);
  step = 'stop_originals';
  await stopPair();

  step = 'stale_index';
  await index.start(server, { existing: true });
  const independent = await connect(index);
  assert.equal(independent.card.body.key, collecting.card.body.key);
  assert.deepEqual(independent.card.body.neighbors, []);
  assert.ok(await indexed(independent, snapshot));
  report.staleIndex = { originals: 8, outdated: 1, withdrawn: 1, noRefresh: 1 };
  const settings = { entry: index.node, pair, pin, expected: fingerprint(core, five) };

  step = 'offline_cold';
  report.offline = await cold(assistant, settings, signal);
  step = 'authorization';
  for (const policy of ['absent', 'deny']) {
    await (await reader(api, core, settings, policy)).blocked();
  }
  const stamp = (pin.stamp[0] === 'A' ? 'B' : 'A') + pin.stamp.slice(1);
  const wrong = { ...pin, stamp };
  await assert.rejects(readWitness(wrong, key(historical)), { code: 'UNAVAILABLE' });
  await (await reader(api, core, { ...settings, pin: wrong })).blocked();

  step = 'witness_exit';
  const warm = await reader(api, core, settings);
  await warm.verified('find');
  await warm.verified('lookup');
  await w.stop();
  await warm.blocked();
  await (await reader(api, core, settings)).blocked();
  step = 'replacement';
  const replacement = await w.witness(server, a, b, 'create', true);
  assert.notEqual(replacement.stamp, pin.stamp);
  await assert.rejects(check(historical), { code: 'UNAVAILABLE' });
  await (await reader(api, core, settings)).blocked();
  await w.stop();
  report.blocked = { noPin: 2, denied: 2, wrongStamp: 2, stoppedWarm: 2, stoppedCold: 2, replaced: 2 };

  step = 'witness_recovery';
  assert.deepEqual(await w.witness(server, a, b, 'existing'), pin);
  assert.ok(await matches(edit));
  assert.equal(await check(withdrawal), null);
  assert.equal(await check(unchecked), null);
  report.recovered = await cold(assistant, settings, signal);

  step = 'original_recovery';
  const reopened = await restartPair();
  for (const channel of reopened) {
    for (const record of [...five, unchecked, edit, withdrawal]) assert.ok(await stored(channel, record));
  }
  const online = await api.joinNetwork(a.node, { allowNode: node => [a.node, b.node].includes(node) });
  for (const record of five) {
    const group = await online.resolve(record);
    assert.equal(group.local.pair, pair);
    assert.equal(group.remote.pair, pair);
    assert.notEqual(group.local.node, group.remote.node);
  }
  await assert.rejects(online.resolve(obsolete.first));
  await assert.rejects(online.resolve(removed.first));
  report.restored = { originalSites: 2, reads: 16, onlineResolve: five.length, staleRejected: 2 };

  // Only now may the operator enable the deliberately unverified post.
  step = 'backfill';
  assert.equal(await check(unchecked), null);
  const fill = backfill(root, server, a, b, pin, signal);
  const initial = await fill(7);
  assert.ok(await matches(unchecked));
  assert.equal(await check(withdrawal), null);
  step = 'backfill_resume';
  const resumed = await fill(0);
  assert.deepEqual(resumed.saved, initial.saved);
  assert.ok(await matches(unchecked));
  assert.equal(await check(withdrawal), null);
  report.batch = {
    verified: initial.verified, repeated: resumed.verified,
    unchangedCursor: true, historicalConfirmed: true, withdrawalSuppressed: true,
  };
  step = 'shutdown';
}

try {
  await run();
  signal.throwIfAborted();
  console.log(JSON.stringify({ passed: true, ...report }));
} catch (error) {
  // A failed operator command can identify the failing protocol step.
  // Never print child diagnostics, arguments, paths or arbitrary reason text.
  if (step.startsWith('backfill') && typeof error?.stdout === 'string') {
    try {
      const { reason } = JSON.parse(error.stdout);
      if (['options', 'page', 'cursor', 'evidence', 'refresh'].includes(reason)) step += '_' + reason;
    } catch { /* Retain the fixed outer step for an unreadable response. */ }
  }
  console.log(JSON.stringify({ passed: false, step }));
  process.exitCode = 1;
}
