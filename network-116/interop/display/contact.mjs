// Separate mailbox exercise. No identity, post or control from run.mjs is
// reused. Only synthetic assistants and fresh private stores participate.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { delivered, participant, session } from '../../test/mail-session.mjs';
import { packages } from '../feed/sites.mjs';
import { load } from '../offline/sites.mjs';
import { fleet } from './fleet.mjs';
import { sender } from './sender.mjs';

const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(55_000)]);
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

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant } = packages();
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const { readWitness } = await load(assistant, 'transport/witness.mjs');
  const { verifyProof } = await load(assistant, 'core/display.mjs');
  using area = mkdtempDisposableSync('/tmp/ew116-contact-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();
  step = 'mail_sites';
  const sites = await fleet(stack, root, server, signal, { mail: true });
  const { a, b, front, relay, index } = sites;
  const pair = core.pairId(a, b);
  const pin = await sites.startWitness('create');
  const fixed = { ...pin, pair, key: sites.key };
  await sites.startPair(pin);
  const left = await api.connectPairNode(a);
  const right = await api.connectPairNode(b);
  step = 'owner_reserve';
  const options = { ...session(), subject: 'contactable' };
  const owner = await participant({ after: cleanup => stack.defer(cleanup) },
    { root, client: assistant }, options, 'publisher', b, true, a);
  step = 'publish';
  const published = await owner('publish', { grant: true });
  assert.equal(published.status, 'published');
  const query = { terms: [options.subject], limit: 1 };
  const { records: [post] } = await right.search(query);
  assert.ok(post.body.id === published.id && post.body.contact.sites.length === 2);
  const key = { owner: post.body.owner, id: post.body.id };
  const check = () => readWitness(pin, { pair, ...key });
  await until(async () => same(await check(), core.toHead(post)));
  assert.deepEqual((await left.read(key)).record, post);

  step = 'isolate';
  const prior = relay.report().changes;
  relay.pauseChanges(true);
  await until(() => relay.report().changes > prior && relay.report().waiting === 0);
  step = 'proof';
  await sites.startIndex(fixed);
  const site = await api.connectMeshNode(index);
  const raw = () => site.meshSearch({ ...query, display: 1 });
  const initial = await until(async () => {
    const result = await raw();
    return result.proofs[0] && result;
  });
  assert.deepEqual(initial.records, [post]);
  const seal = verifyProof(fixed, post, initial.proofs[0]);
  const channels = [front, relay];
  const puts = () => channels.map(site => site.mail().put);
  const reads = () => channels.map(site => site.report().reads);
  const remaining = async number => {
    assert.deepEqual(await owner('remaining'), { available: 2, total: 2, remaining: number });
  };
  const input = { ...options, a, b, index, pin: fixed, signature: post.signature };
  async function attempt(name, offline = false) {
    signal.throwIfAborted();
    let before;
    let seen;
    const sentBefore = puts();
    try {
      const outcome = await sender(assistant, root, name, input, ready => {
        assert.equal(ready.at, seal.at);
        seen = ready.seen;
        before = reads();
        if (offline) relay.offline(true);
      });
      const expected = name === 'control' ? 2 : 1;
      const changes = reads().map((value, i) => value - before[i]);
      assert.deepEqual(changes, [expected, expected]);
      assert.deepEqual(puts(), sentBefore.map(value => value + (name === 'control' ? 1 : 0)));
      assert.equal(outcome.status, name === 'control' ? 'stored' : 'unavailable');
      return { outcome, seen };
    } finally {
      if (offline) relay.offline(false);
    }
  }

  step = 'control';
  await remaining(0);
  const { outcome } = await attempt('control');
  assert.deepEqual(puts(), [1, 1]);
  await remaining(1);
  delivered(await owner('receive'), outcome, 'ask');
  await remaining(0);
  report.control = { previews: 1, originalReads: 4, puts: 2, received: 1, copies: 2 };
  step = 'withdraw_b';
  const stopped = await owner('withdraw', { id: published.id, grant: true });
  const receipt = Date.now();
  assert.equal(stopped.status, 'withdrawn');
  assert.equal(await check(), null);
  assert.deepEqual((await left.read(key)).record, post);
  const withdrawn = await right.read(key);
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(core.verifyPost(withdrawn.record).version, 2);

  step = 'stale_ask';
  const stale = await attempt('stale');
  assert.ok(stale.seen >= receipt && stale.seen < seal.until);
  await remaining(0);
  step = 'unverifiable_ask';
  const lost = await attempt('disconnected', true);
  assert.ok(lost.seen >= receipt && lost.seen < seal.until);
  await remaining(0);
  assert.deepEqual(puts(), [1, 1]);
  report.denied = { attempts: 2, originalReads: 4, previews: 0, newPuts: 0, remaining: 0 };
  step = 'accept_after_withdraw';
  const accept = await owner('accept', { thread: outcome.thread, grant: true });
  assert.equal(accept.error, 'INVALID_RECORD');
  assert.deepEqual(puts(), [1, 1]);
  report.denied.acceptBlocked = true;

  step = 'observe_cutover';
  const network = await api.joinNetwork(index, {
    displays: [fixed], allowNode: node => node === index,
  });
  let lastVisible = lost.seen;
  let samples = 0;
  const blockedAt = await until(async () => {
    const page = await network.lookup(query);
    const at = Date.now();
    samples++;
    if (page.records.length) {
      assert.equal(page.status, 'found');
      assert.deepEqual(page.records, [post]);
      assert.equal(page.evidence[0].display.at, seal.at);
      assert.ok(at < seal.until);
      lastVisible = at;
      return null;
    }
    assert.ok(['partial', 'unavailable'].includes(page.status));
    return at;
  }, 16_000, 250);
  const final = await raw();
  assert.deepEqual(final.records, [post]);
  assert.deepEqual(final.proofs, [false]);
  assert.ok(lastVisible < blockedAt && blockedAt < seal.until && sites.counts.answered >= 2);
  assert.deepEqual((await left.read(key)).record, post);
  assert.deepEqual(puts(), [1, 1]);
  report.timelineMs = {
    signed: 0, withdrawn: receipt - seal.at, firstStaleHit: stale.seen - seal.at,
    lastVisible: lastVisible - seal.at, firstBlocked: blockedAt - seal.at,
    observationGap: blockedAt - lastVisible,
  };
  report.observations = samples;
  step = 'shutdown';
  await owner('close');
}

try {
  await run();
  signal.throwIfAborted();
  console.log(JSON.stringify({ passed: true, elapsedMs: Math.round(performance.now() - started), ...report }));
} catch {
  console.log(JSON.stringify({ passed: false, step, ...report }));
  process.exitCode = 1;
}
