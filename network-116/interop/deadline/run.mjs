// The same package-external driver measures both releases. No implementation
// or version sniffing: classify only the observed searches and signed results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fleet } from '../display/fleet.mjs';
import { packages } from '../feed/sites.mjs';
import { load } from '../offline/sites.mjs';
import { relay } from './relay.mjs';
import { openReader } from './reader.mjs';

const stop = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop.abort());
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(55_000)]);
const started = performance.now();
const plans = [['fast', 0], ['short', 3300], ['long', 6000], ['late', 8500], ['reuse', 0]];
const lanes = ['http', 'mcp'].flatMap(protocol => ['find', 'lookup'].map(method => ({ protocol, method })));
const report = {
  planned: plans.length * lanes.length, joins: [], pages: [], clean: false,
  measured: false, passed: false, outcome: 'toolFailure', stage: 'packages',
};

async function waitFor(test) {
  const end = performance.now() + 8000;
  do {
    signal.throwIfAborted();
    if (await test()) return;
    await delay(120, undefined, { signal });
  } while (performance.now() < end);
  assert.fail('NOT_SETTLED');
}

// The advertised origin is the relay. The original G7 launcher deliberately
// uses its own port, so only this independent index needs a separate start.
async function startIndex(stack, root, server, node, source, pin) {
  const cwd = join(root, 'subscriber');
  mkdirSync(cwd, { mode: 0o700 });
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
    join(server, 'server.mjs'), '--port', '0', '--origin', node, '--db', 'local.db', '--mesh', 'mesh.db',
    '--neighbor', source, '--display-group', 'create', 'display.db', pin.node, pin.pair, pin.stamp, pin.key,
  ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => child.once('close', (...args) => resolve(args)));
  stack.defer(async () => {
    const kill = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      assert.ok(child.kill('SIGTERM'));
      assert.deepEqual(await closed, [0, null]);
    } finally {
      clearTimeout(kill);
    }
  });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const [line] = await Promise.race([
    once(child.stdout, 'data', { signal: deadline }), closed, once(child, 'error'),
  ]);
  assert.ok(Buffer.isBuffer(line) && line.length <= 128 && line.at(-1) === 10);
  child.stdout.resume();
  return line.toString().trimEnd();
}

async function setup(stack, root, server, assistant) {
  const { connectMeshNode } = await load(assistant, 'assistant/index.mjs');
  const { signPost, pairId, createOwner, toHead } = await load(assistant, 'core/index.mjs');
  const { readWitness } = await load(assistant, 'transport/witness.mjs');
  const { verifyProof } = await load(assistant, 'core/display.mjs');
  report.stage = 'originals';
  const sites = await fleet(stack, root, server, signal);
  const witness = await sites.startWitness('create');
  const pair = pairId(sites.a, sites.b);
  const pin = { ...witness, pair, key: sites.key };
  await sites.startPair(witness);
  const left = await connectMeshNode(sites.a);
  const right = await connectMeshNode(sites.b);
  const records = [];
  for (let i = 0; i < 5; i++) {
    signal.throwIfAborted();
    const { owner, privateKey } = createOwner();
    const id = 'entry';
    const record = signPost({
      pair, owner, id, action: 'publish', version: 1, audience: 'public', contact: false,
      text: 'collection', keywords: [], expiresAt: null,
    }, privateKey);
    assert.deepEqual(await left.submit(record), { scope: 'local', status: 'stored', owner, id, version: 1 });
    await waitFor(async () => {
      const head = await readWitness(witness, { pair, owner, id });
      if (!head) return false;
      assert.deepEqual(head, toHead(record));
      return true;
    });
    assert.deepEqual(await right.read({ owner, id }), { scope: 'local', status: 'active', record });
    records.push(record);
  }
  assert.equal(new Set(records.map(record => record.body.owner)).size, 5);
  // Even the withheld answers must be genuine, otherwise a timeout does not
  // measure how much usable data the old or new deadline discarded.
  function verify(page) {
    assert.ok(page.scope === 'local' && page.cursor === null && page.records.length === 5 && page.proofs.length === 5);
    const seen = new Set();
    for (const [i, record] of page.records.entries()) {
      assert.deepEqual(record, records.find(original => original.signature === record.signature));
      verifyProof(pin, record, page.proofs[i]);
      seen.add(record.signature);
    }
    assert.equal(seen.size, 5);
    return seen.size;
  }

  report.stage = 'index';
  const gate = await relay(stack, signal);
  const endpoint = await startIndex(stack, root, server, gate.node, sites.a, pin);
  gate.route(endpoint, verify);
  const index = await connectMeshNode(gate.node);
  assert.equal(index.display, 1);
  await waitFor(async () => {
    const page = await index.meshSearch({ terms: ['collection'], limit: 5, display: 1 });
    if (page.records.length !== 5 || !page.proofs.every(Boolean)) return false;
    return verify(page) === 5;
  });
  return { gate, pin, records };
}

async function run(stack) {
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  const { server, assistant, counts } = packages();
  report.packages = counts;
  const area = stack.use(mkdtempDisposableSync('/tmp/ew116-deadline-'));
  const { gate, pin, records } = await setup(stack, realpathSync(area.path), server, assistant);
  report.stage = 'join';
  const readers = await Promise.all(lanes.map(lane =>
    openReader(stack, assistant, { ...lane, index: gate.node, pin, records }, signal)));
  report.joins = readers.map((reader, i) => ({ ...lanes[i], ...reader.discovery }));
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  stack.defer(() => lag.disable());

  for (const [step, holdMs] of plans) {
    signal.throwIfAborted();
    report.stage = step;
    const rows = lanes.map(lane => ({ ...lane, step, holdMs, forwarded: 0 }));
    report.pages.push(...rows);
    gate.begin(rows);
    await Promise.all(readers.map(async (reader, i) => Object.assign(rows[i], await reader.page())));
  }

  report.stage = 'late_replies';
  report.probes = await gate.drain();
  await delay(150, undefined, { signal });
  const summaries = await Promise.all(readers.map(reader => reader.finish()));
  for (const [i, summary] of summaries.entries()) {
    const rows = report.pages.filter((_, j) => j % lanes.length === i);
    assert.equal(rows.length, summary.arrivedMs.length);
    for (const [j, row] of rows.entries()) {
      row.arrivedMs = summary.arrivedMs[j];
      row.requests = summary.requests[j];
    }
  }
  report.stable = summaries.every(summary => summary.stable);
  report.unexpected = summaries.reduce((sum, summary) => sum + summary.unexpected, 0);
  report.maxLoopMs = Math.round(lag.max / 1e4) / 100;
  report.stage = 'shutdown';
}

function classify() {
  const { pages } = report;
  report.requests = pages.reduce((sum, row) => sum + row.requests, 0);
  report.extraSearches = pages.reduce((sum, row) =>
    sum + Math.max(0, Math.max(row.forwarded, row.requests) - 1), 0);
  report.verified = pages.reduce((sum, row) => sum + row.verified, 0);
  report.found = pages.filter(row => row.status === 'found').length;
  report.unavailable = pages.filter(row => row.status === 'unavailable').length;
  const matches = (row, old) => {
    if (!row.valid || row.requests !== 1 || row.forwarded !== 1 || row.http !== 200
        || row.offered !== 5 || row.heldMs < row.holdMs - 5) return false;
    const timeout = row.step === 'late' || (old && row.holdMs !== 0);
    if (timeout) {
      const target = old ? 3000 : 8000;
      return row.status === 'unavailable' && row.hits === 0 && row.verified === 0
        && row.ms >= target - 150 && row.ms <= target + 200
        && (row.arrivedMs === null || row.arrivedMs > row.ms);
    }
    return row.status === 'found' && row.verified === 5 && row.hits === 5 && !row.disconnected
      && row.arrivedMs !== null && row.arrivedMs >= row.holdMs - 5
      && row.ms < (row.holdMs === 0 ? 2000 : 8000);
  };
  const valid = pages.length === report.planned && report.stable && report.unexpected === 0;
  report.measured = true;
  report.passed = valid && pages.every(row => matches(row, false));
  const legacy = valid && pages.every(row => matches(row, true));
  report.outcome = report.passed ? 'g10' : legacy ? 'legacy3s' : 'mismatch';
  report.stage = 'complete';
  return report.passed ? 0 : legacy ? 2 : 1;
}

const stack = new AsyncDisposableStack();
try {
  try {
    await run(stack);
  } finally {
    await stack.disposeAsync();
    report.clean = true;
  }
  signal.throwIfAborted();
  process.exitCode = classify();
} catch {
  process.exitCode = 1;
}
report.elapsedMs = Math.round(performance.now() - started);
console.log(JSON.stringify(report));
