// G8. Two real groups, one independent subscriber. Only convergence probes
// poll for state changes. The cold assistant never replays an operation.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { fleet } from '../display/fleet.mjs';
import { packages } from '../feed/sites.mjs';
import { load } from '../offline/sites.mjs';
import { indexSite } from './index.mjs';
import { cold } from './reader.mjs';

const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(95_000)]);
const started = performance.now();
const report = { runs: {} };
let step = 'packages';

async function until(check, budget = 8000, pause = 100) {
  const end = performance.now() + budget;
  do {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    await delay(pause, null, { signal });
  } while (performance.now() < end);
  assert.fail('NOT_SETTLED');
}

function sample(core, group, { shared, retained } = {}) {
  const { owner, privateKey } = shared ?? core.createOwner();
  const key = { pair: group.fixed.pair, owner, id: 'entry' };
  const publish = (version, text) => core.signPost({
    ...key, action: 'publish', version, audience: 'public', contact: false, text, keywords: [], expiresAt: null,
  }, privateKey);
  return {
    key, post: publish(1, shared ? 'coincident' : retained ? 'collection retained' : 'collection'),
    revise: () => publish(2, 'collection revised'),
    stop: () => core.signPost({ ...key, action: 'withdraw', version: 2 }, privateKey),
  };
}

async function stored(channel, record) {
  const { owner, id, action } = record.body;
  assert.deepEqual(await channel.read({ owner, id }), {
    scope: 'local', status: action === 'withdraw' ? 'withdrawn' : 'active', record,
  });
}

async function submit(channel, record) {
  const { owner, id, version, action } = record.body;
  assert.deepEqual(await channel.submit(record), {
    scope: 'local', status: action === 'withdraw' ? 'withdrawn' : 'stored', owner, id, version,
  });
}

const signatures = rows => rows.map(row => row.signature).sort();

// Inspect the index's raw evidence separately from the assistant output.
// A missing proof and a known veto are intentionally different expectations.
function probes(groups, verifyProof) {
  const pins = new Map(groups.map(group => [group.fixed.pair, group.fixed]));
  const observedVetoes = new Set();
  return async (site, term, { signed, blocked = [], missing = [] }) => {
    const expected = signatures([...signed, ...blocked, ...missing]);
    const page = await until(async () => {
      const reply = await site.meshSearch({ terms: [term], display: 1, limit: 5 });
      for (const record of blocked) {
        if (!observedVetoes.has(record)) continue;
        const i = reply.records.findIndex(item => item.signature === record.signature);
        assert.equal(reply.proofs[i], false);
      }
      if (!same(signatures(reply.records), expected)) return;
      const ready = reply.records.every((row, i) => {
        const proof = reply.proofs[i];
        if (blocked.some(item => item.signature === row.signature)) return proof === false;
        if (missing.some(item => item.signature === row.signature)) return proof === null;
        return Boolean(proof);
      });
      if (ready) return reply;
    }, 18_000, 250);
    assert.equal(page.cursor, null);
    assert.equal(page.proofs.length, page.records.length);
    for (const record of blocked) observedVetoes.add(record);
    const result = new Map();
    for (const record of signed) {
      const i = page.records.findIndex(item => item.signature === record.signature);
      assert.deepEqual(page.records[i], record);
      const proof = page.proofs[i];
      const seal = verifyProof(pins.get(record.body.pair), record, proof);
      result.set(record, { proof, seal });
    }
    return result;
  };
}

async function run() {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant, counts } = packages();
  // packages() already checked each file against the role's manifest.
  // This drill also requires the same common protocol on both sides.
  const manifest = dir => readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trimEnd().split('\n');
  const serverFiles = new Set(manifest(server));
  for (const line of manifest(assistant)) {
    if (/  (core|transport)\//.test(line)) assert.ok(serverFiles.has(line));
  }
  report.packages = counts;
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const { verifyProof } = await load(assistant, 'core/display.mjs');
  const { readWitness, observeWitness } = await load(assistant, 'transport/witness.mjs');
  using area = mkdtempDisposableSync('/tmp/ew116-groups-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();

  async function startGroup(name) {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    const sites = await fleet(stack, dir, server, signal);
    const pin = await sites.startWitness('create');
    const pair = core.pairId(sites.a, sites.b);
    const fixed = { ...pin, pair, key: sites.key };
    await sites.startPair(pin);
    const left = await api.connectMeshNode(sites.a);
    const right = await api.connectMeshNode(sites.b);
    assert.ok(left.pair === pair && right.pair === pair);
    return { ...sites, pin, fixed, left, right };
  }
  step = 'start_groups';
  const x = await startGroup('first');
  const y = await startGroup('second');
  const groups = [x, y];
  const origins = groups.flatMap(group => [group.a, group.b]);
  const displays = groups.map(group => group.fixed);
  assert.notEqual(x.fixed.key, y.fixed.key);
  assert.notEqual(x.fixed.pair, y.fixed.pair);

  step = 'automatic_confirmation';
  const shared = core.createOwner();
  const veto = sample(core, x);
  const remaining = sample(core, x, { retained: true });
  const first = sample(core, x, { shared });
  const edit = sample(core, y);
  const remove = sample(core, y);
  const steady = sample(core, y, { retained: true });
  const second = sample(core, y, { shared });
  const healthy = [edit.post, remove.post, steady.post];
  const main = [veto.post, remaining.post, ...healthy];
  const cross = [first.post, second.post];
  async function commit(group, row, record = row.post) {
    await submit(group.left, record);
    const head = record.body.action === 'withdraw' ? null : core.toHead(record);
    await until(async () => same(await readWitness(group.pin, row.key), head));
    if (!head) {
      await until(async () => same((await group.right.read({ owner: row.key.owner, id: row.key.id })).record, record));
    }
    await stored(group.right, record);
  }
  for (const row of [veto, remaining, first]) await commit(x, row);
  for (const row of [edit, remove, steady, second]) await commit(y, row);
  step = 'cut_first_replication';
  const before = x.relay.report().changes;
  x.relay.pauseChanges(true);
  await until(() => x.relay.report().changes > before && x.relay.report().waiting === 0);

  step = 'index_start';
  const index = await indexSite(stack, root, server, groups, signal);
  report.background = index.counts;
  await index.start('create');
  let site = await api.connectMeshNode(index.node);
  assert.equal(site.display, 1);
  const probe = probes(groups, verifyProof);
  step = 'initial_proofs';
  const initial = await probe(site, 'collection', { signed: main });
  const sharedPage = await probe(site, 'coincident', { signed: cross });
  for (const [group, record, foreign] of [[x, first.post, second.post], [y, second.post, first.post]]) {
    assert.throws(() => verifyProof(group.fixed, record, sharedPage.get(foreign).proof), { code: 'INVALID_RECORD' });
  }
  report.initial = { confirmed: main.length + cross.length, swappedProofsRejected: 2,
    tips: [initial.get(remaining.post).seal.tip, initial.get(steady.post).seal.tip] };
  const modes = [['http', 'find'], ['http', 'lookup'], ['mcp', 'find'], ['mcp', 'lookup']];
  async function exercise(label, records, options = {}) {
    const { methods = modes, access = [], pins = displays, partial = true, owner, paginate, live, disconnect } = options;
    const results = report.runs[label] = [];
    const expected = records.map(record => ({
      signature: record.signature, pair: record.body.pair, live: record === live,
    }));
    for (const [protocol, method] of methods) {
      step = label + '_' + protocol + '_' + method;
      const searches = index.searches();
      const stats = await cold(assistant, {
        index: index.node, origins, protocol, method, displays: pins, access, owner,
        paginate, partial, expected, retained: options.retained, fallback: !!live || !!disconnect,
      }, signal, disconnect);
      assert.equal(index.searches() - searches, stats.pages.length);
      results.push(stats);
    }
  }
  const both = [['http', 'lookup'], ['mcp', 'find']];
  await exercise('initial', main, { partial: false, paginate: true });
  await exercise('untrusted', healthy, { pins: [y.fixed], methods: both });
  await exercise('shared', cross, { owner: shared.owner, partial: false, methods: both });

  step = 'first_group_veto';
  const stopped = first.stop();
  await submit(x.right, stopped);
  assert.equal(await readWitness(x.pin, first.key), null);
  assert.equal(await observeWitness(x.pin, core.toHead(veto.stop())), true);
  assert.equal(await readWitness(x.pin, veto.key), null);
  async function stillStale() {
    await stored(x.left, first.post);
    await stored(x.right, stopped);
    await stored(x.left, veto.post);
    await stored(x.right, veto.post);
  }
  await stillStale();
  step = 'veto_delivery';
  const unblocked = [remaining.post, ...healthy];
  const known = await probe(site, 'collection', { signed: unblocked, blocked: [veto.post] });
  const crossState = { signed: [second.post], blocked: [first.post] };
  await probe(site, 'coincident', crossState);
  const leftSeal = known.get(remaining.post).seal;
  const rightSeal = known.get(steady.post).seal;
  assert.equal(leftSeal.tip, rightSeal.tip);
  assert.notEqual(leftSeal.root, rightSeal.root);
  report.veto = { onlyWitness: 1, onlyB: 1, equalTip: leftSeal.tip, differentRoots: true };
  await exercise('veto', unblocked, { access: origins, methods: both });
  await exercise('sharedVeto', [second.post], { owner: shared.owner, access: origins, methods: both });

  step = 'first_witness_stop';
  await x.stopWitness();
  const outageStart = performance.now();
  const prior = structuredClone(index.counts);
  step = 'second_group_changes';
  const revised = edit.revise();
  await commit(y, edit, revised);
  await commit(y, remove, remove.stop());
  const kept = [revised, steady.post];
  const survivors = [remaining.post, ...kept];
  const offline = { signed: kept, blocked: [veto.post], missing: [remaining.post] };
  step = 'independent_progress';
  const during = await probe(site, 'collection', offline);
  await probe(site, 'coincident', crossState);
  assert.ok(during.get(revised).seal.tip > rightSeal.tip);
  assert.ok(index.counts[0].attempts > prior[0].attempts && index.counts[1].answered > prior[1].answered);
  assert.ok(Date.now() < leftSeal.until);
  report.outage = { elapsedUpperMs: Math.round(performance.now() - outageStart), stoppedBeforeExpiry: true,
    edited: 1, removed: 1, healthyTip: during.get(revised).seal.tip };
  const fallback = { access: origins, live: remaining.post };
  await exercise('fallback', survivors, fallback);
  await exercise('fallbackComplete', [remaining.post, steady.post], {
    ...fallback, retained: true, partial: false, methods: both,
  });
  await exercise('denied', kept);
  await exercise('deniedRetained', [steady.post], { retained: true, methods: both });
  await exercise('onePermission', kept, { access: [x.a, y.a, y.b], methods: both });
  await exercise('oneOffline', kept, { access: origins, disconnect: x.relay.offline, methods: both });

  step = 'index_stop';
  const identity = site.card.body.key;
  await index.stop();
  step = 'mixed_configuration';
  await index.start('mixed');
  step = 'swapped_stores';
  await index.start('swapped');
  step = 'index_reopen';
  await index.start('existing');
  site = await api.connectMeshNode(index.node);
  assert.equal(site.card.body.key, identity);
  await probe(site, 'collection', offline);
  await probe(site, 'coincident', crossState);
  report.reopen = { mixedRejected: true, swappedRejected: true, sameIndex: true, reversedOrder: true };
  await exercise('reopened', survivors, { ...fallback, methods: both });
  await exercise('reopenedDenied', kept, { methods: both });

  step = 'first_witness_reopen';
  assert.deepEqual(await x.startWitness('existing'), x.pin);
  const restored = await probe(site, 'collection', { signed: survivors, blocked: [veto.post] });
  await probe(site, 'coincident', crossState);
  const recovered = restored.get(remaining.post).seal;
  assert.equal(recovered.tip, leftSeal.tip);
  assert.equal(recovered.root, leftSeal.root);
  assert.ok(recovered.at > leftSeal.at);
  await exercise('restored', survivors, { access: origins });
  await exercise('sharedRestored', [second.post], { owner: shared.owner, access: origins, methods: both });
  await stillStale();
  step = 'shutdown';
  await index.stop();
  assert.ok(index.counts[0].attempts > index.counts[0].answered && index.counts[0].answered >= 3);
  assert.ok(index.counts[1].attempts === index.counts[1].answered && index.counts[1].answered >= 3);
  const runs = Object.values(report.runs).flat();
  const pages = runs.flatMap(run => run.pages);
  const queries = pages.reduce((sum, page) => sum + page.searches, 0);
  report.totals = {
    assistants: runs.length, queries, probes: index.searches() - queries,
    originals: origins.map((_, i) => pages.reduce((sum, page) => sum + page.reads[i], 0)),
    witness: pages.reduce((sum, page) => sum + page.witness, 0),
    proved: pages.reduce((sum, page) => sum + page.proved, 0),
    partial: pages.filter(page => page.status === 'partial').length,
  };
}

try {
  await run();
  signal.throwIfAborted();
  console.log(JSON.stringify({ passed: true, elapsedMs: Math.round(performance.now() - started), ...report }));
} catch (error) {
  const phase = error?.readerStage;
  if (['start', 'join', 'first', 'first_part', 'next_part', 'calls', 'result'].includes(phase)) step += '_' + phase;
  console.log(JSON.stringify({ passed: false, step, ...report }));
  process.exitCode = 1;
}
