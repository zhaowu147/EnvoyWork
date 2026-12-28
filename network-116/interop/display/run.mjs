// Four real services. Queries never update the stale index or the witness
// directly. All convergence waits are outside the measured assistant calls.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { packages } from '../feed/sites.mjs';
import { load } from '../offline/sites.mjs';
import { fleet } from './fleet.mjs';
import { cold } from './reader.mjs';

const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(95_000)]);
const started = performance.now();
const report = {};
let step = 'packages';

async function until(test, budget = 8000, interval = 100) {
  const end = performance.now() + budget;
  do {
    signal.throwIfAborted();
    const result = await test();
    if (result) return result;
    await delay(interval, null, { signal });
  } while (performance.now() < end);
  assert.fail('NOT_SETTLED');
}

function sample(core, pair, text, expiresAt = null) {
  const { owner, privateKey } = core.createOwner();
  const key = { pair, owner, id: 'entry' };
  const post = core.signPost({
    ...key, action: 'publish', version: 1, audience: 'public',
    contact: false, text, keywords: [], expiresAt,
  }, privateKey);
  const stop = core.signPost({ ...key, action: 'withdraw', version: 2 }, privateKey);
  return { key, post, stop, head: core.toHead(post), signature: post.signature };
}

async function stored(channel, row, withdrawn = false) {
  const { owner, id } = row.key;
  assert.deepEqual(await channel.read({ owner, id }), {
    scope: 'local', status: withdrawn ? 'withdrawn' : 'active', record: withdrawn ? row.stop : row.post,
  });
}

const signatures = rows => rows.map(row => row.signature).sort();

function checkPage(page, rows, blocked, signed, verify) {
  assert.equal(page.cursor, null);
  assert.deepEqual(signatures(page.records), signatures(rows));
  assert.equal(page.proofs.length, rows.length);
  for (const [i, record] of page.records.entries()) {
    const proof = page.proofs[i];
    if (blocked.some(row => row.signature === record.signature)) assert.equal(proof, false);
    else if (signed) verify(record, proof);
    else assert.equal(proof, null);
  }
}

// Negative checks use copies of actual signed bytes and an explicit verifier
// time. No artificial page or clock enters the service or assistant process.
function negativeCases(verifyProof, pin, page, deadline) {
  const [first, other] = page.records;
  const proof = page.proofs[0];
  const { at, until } = proof.seal.body;
  const altered = structuredClone(proof);
  const retimed = structuredClone(proof);
  const change = value => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
  altered.seal.body.root = change(altered.seal.body.root);
  retimed.seal.body.at++;
  retimed.seal.body.until++;
  const cases = {
    misbound: [pin, other, proof],
    root: [pin, first, altered],
    time: [pin, first, retimed],
    instance: [{ ...pin, stamp: change(pin.stamp) }, first, proof],
    future: [pin, first, proof, at - 2001],
    expired: [pin, first, proof, until],
    postExpiry: [pin, deadline.records[0], deadline.proofs[0], deadline.records[0].body.expiresAt],
  };
  for (const args of Object.values(cases)) {
    assert.throws(() => verifyProof(...args), { code: 'INVALID_RECORD' });
  }
  return Object.keys(cases);
}

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant, counts } = packages();
  report.packages = counts;
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const { verifyProof } = await load(assistant, 'core/display.mjs');
  const { readWitness, observeWitness } = await load(assistant, 'transport/witness.mjs');
  using area = mkdtempDisposableSync('/tmp/ew116-display-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();
  step = 'witness_start';
  const sites = await fleet(stack, root, server, signal);
  const { a, b, index, relay } = sites;
  const pair = core.pairId(a, b);
  const pin = await sites.startWitness('create');
  const fixed = { ...pin, pair, key: sites.key };
  const verify = (record, proof) => verifyProof(fixed, record, proof);
  const check = row => readWitness(pin, row.key);
  step = 'pair_start';
  await sites.startPair(pin);
  const left = await api.connectMeshNode(a);
  const right = await api.connectMeshNode(b);
  assert.ok(left.pair === pair && right.pair === pair);
  assert.equal(left.display, undefined);
  const posts = Array.from({ length: 5 }, (_, i) =>
    sample(core, pair, i === 1 ? 'collection veto' : 'collection'));
  const [removed, observed, ...retained] = posts;
  const publish = async row => {
    const { owner, id } = row.key;
    assert.deepEqual(await left.submit(row.post), { scope: 'local', owner, id, version: 1, status: 'stored' });
    await until(async () => same(await check(row), row.head));
    await stored(right, row);
  };
  step = 'automatic';
  for (const row of posts) await publish(row);
  const expiring = sample(core, pair, 'temporary', Date.now() + 15_000);
  await publish(expiring);
  step = 'cut_replication';
  const attempts = relay.report().changes;
  relay.pauseChanges(true);
  await until(() => relay.report().changes > attempts && relay.report().waiting === 0);

  const lookup = (site, term = 'collection') => site.meshSearch({ terms: [term], display: 1, limit: 5 });
  step = 'index_start';
  await sites.startIndex(fixed);
  let site = await api.connectMeshNode(index);
  assert.equal(site.display, 1);
  const initial = await until(async () => {
    const page = await lookup(site);
    return page.records.length === 5 && page.proofs.every(Boolean) && page;
  });
  checkPage(initial, posts, [], true, verify);
  const expiry = await lookup(site, 'temporary');
  checkPage(expiry, [expiring], [], true, verify);
  assert.ok(expiring.post.body.expiresAt < expiry.proofs[0].seal.body.until);
  const old = await site.meshSearch({ terms: ['collection'], limit: 5 });
  assert.ok(!Object.hasOwn(old, 'proofs'));
  assert.deepEqual(signatures(old.records), signatures(posts));
  assert.equal(sites.counts.answered, 1);
  report.initial = { confirmed: 6, unrequestedProofs: 0, backgroundPages: sites.counts.answered };
  step = 'independent_verification';
  report.verifierRejected = negativeCases(verifyProof, fixed, initial, expiry);

  const read = (options = {}) => cold({
    assistant, index, a, b, pin: fixed, method: 'lookup', protocol: 'http', access: 'index',
    expected: signatures(posts), ...options,
  }, signal);
  step = 'shorter_lifetime';
  await read({ term: 'temporary', expected: [expiring.signature] });
  report.comparison = {};
  const firstPoll = sites.counts.feed;
  for (const protocol of ['http', 'mcp']) {
    for (const method of ['find', 'lookup']) {
      const label = protocol + '_' + method;
      const result = report.comparison[label] = {};
      for (const access of ['index', 'witness', 'pair']) {
        step = label + '_' + access;
        result[access] = await read({ protocol, method, access, proof: access === 'index', repeat: true });
      }
    }
  }
  assert.equal(sites.counts.perItem, 0);
  assert.equal(sites.counts.feed, firstPoll);
  report.foreground = { cold: 12, reused: 12, pageContinuations: 4, extraSubscriptions: 0 };

  step = 'one_sided';
  const { owner, id } = removed.key;
  const before = Date.now();
  assert.deepEqual(await right.submit(removed.stop), { scope: 'local', owner, id, version: 2, status: 'withdrawn' });
  await stored(left, removed);
  await stored(right, removed, true);
  assert.equal(await check(removed), null);
  step = 'witness_only';
  assert.equal(await observeWitness(pin, core.toHead(observed.stop)), true);
  assert.equal(await check(observed), null);
  await stored(left, observed);
  await stored(right, observed);
  step = 'old_window';
  const window = await lookup(site);
  checkPage(window, posts, [], true, verify);
  assert.ok(window.proofs.every(proof => proof.seal.body.at <= before));
  const refused = await read({ denied: removed.signature });
  const live = await read({ access: 'pair', denied: removed.signature });
  report.shortWindow = {
    stillVisible: 5, proofOnlyResolveReads: refused.resolveReads, realResolveReads: live.resolveReads,
    rejectedByBothPolicies: true, seenWithdrawalBlocked: live.knownBlocked,
  };

  step = 'background_veto';
  const rejected = [removed, observed];
  const mixed = await until(async () => {
    const page = await lookup(site);
    return page.proofs.includes(false) && page;
  }, 16_000, 250);
  checkPage(mixed, posts, rejected, true, verify);
  const elapsed = Date.now() - before;
  const freshProof = mixed.proofs.find(Boolean);
  assert.ok(freshProof.seal.body.tip > initial.proofs[0].seal.body.tip);
  const filtered = { access: 'pair', partial: true, expected: signatures(retained) };
  const veto = { ...filtered, term: 'veto', expected: [] };
  report.mixed = { elapsedUpperMs: elapsed, false: 2, proved: 3 };
  for (const method of ['find', 'lookup']) {
    step = 'mixed_' + method;
    const all = await read({ ...filtered, method });
    const only = await read({ ...veto, method, protocol: 'mcp' });
    report.mixed[method] = { originals: all.originals, witnessOnlyVetoReads: only.originals };
  }

  step = 'witness_outage';
  await sites.stopWitness();
  const unavailable = await until(async () => {
    const page = await lookup(site);
    return page.proofs.includes(null) && page;
  }, 16_000, 250);
  checkPage(unavailable, posts, rejected, false, verify);
  assert.ok(Date.now() < freshProof.seal.body.until);
  assert.ok(Date.now() >= expiring.post.body.expiresAt);
  assert.deepEqual((await lookup(site, 'temporary')).records, []);
  const fallback = { ...filtered, evidence: 'pair' };
  const blocked = { partial: true, expected: [] };
  report.offline = { false: 2, null: 3, stoppedBeforeDeadline: true, earlierPostExpired: true };
  for (const method of ['find', 'lookup']) {
    step = 'fallback_' + method;
    await read({ ...blocked, method });
    const page = await read({ ...fallback, method, protocol: 'mcp' });
    report.offline[method] = { originals: page.originals, witness: page.witness };
  }

  step = 'index_reopen';
  const prior = site.card.body.key;
  await sites.stopIndex();
  await sites.startIndex(fixed, true);
  site = await api.connectMeshNode(index);
  assert.equal(site.card.body.key, prior);
  checkPage(await lookup(site), posts, rejected, false, verify);
  await read(veto);
  await read(fallback);
  step = 'witness_reopen';
  assert.deepEqual(await sites.startWitness('existing'), pin);
  const restored = await until(async () => {
    const page = await lookup(site);
    return page.proofs.some(Boolean) && page;
  }, 12_000, 250);
  checkPage(restored, posts, rejected, true, verify);
  await read({ ...filtered, method: 'find', protocol: 'mcp' });
  await read(filtered);
  await stored(left, observed);
  await stored(right, observed);
  await stored(left, removed);
  await stored(right, removed, true);
  report.restored = { proved: 3, vetoed: 2, bothOldCopies: true, confirmedAfterReopen: true };
  step = 'shutdown';
  await sites.stopIndex();
  assert.equal(sites.counts.perItem, 0);
  assert.ok(sites.counts.feed >= sites.counts.answered && sites.counts.answered >= 3);
  report.background = sites.counts;
}

try {
  await run();
  signal.throwIfAborted();
  console.log(JSON.stringify({ passed: true, elapsedMs: Math.round(performance.now() - started), ...report }));
} catch (error) {
  const phase = error?.readerStage;
  if (['start', 'join', 'first', 'repeat', 'pagination', 'resolve', 'known_withdrawal'].includes(phase)) {
    step += '_' + phase;
  }
  console.log(JSON.stringify({ passed: false, step, ...report }));
  process.exitCode = 1;
}
