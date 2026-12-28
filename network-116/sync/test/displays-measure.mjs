// Cold-open and local proof cost across real private databases. As in the G7
// measurement, initial synthetic rows are a fixture, not a timed network import.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDisplayTree, verifyProof } from '../../core/display.mjs';
import { feedItem } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openDisplays } from '../display.mjs';
import { openReplicaStore } from '../feed-store.mjs';
import { delta, source, until } from './displays-fixture.mjs';

const groups = 8;
const size = 110_000;
const perGroup = size / groups;
const ms = value => Math.round(value * 100) / 100;
const sum = values => values.reduce((a, b) => a + b, 0);
const confirmed = (seq, record) => feedItem(seq, 'confirmed', toHead(record));

function prepare(path, witness, author, deadline) {
  const { pin } = witness;
  const { owner, privateKey } = author;
  const digest = n => hash('sha256', pin.pair + '/' + n, 'base64url');
  const post = (id, version) => signPost({
    owner, id, pair: pin.pair, version, action: 'publish', audience: 'public',
    keywords: [], contact: false, text: 'synthetic', expiresAt: null,
  }, privateKey);
  const old = post('current', 1);
  const current = post('current', 2);
  const removed = post('removed', 1);
  const withdrawal = signPost({
    owner, id: 'removed', pair: pin.pair, version: 2, action: 'withdraw',
  }, privateKey);
  const rows = Array.from({ length: perGroup }, (_, i) => ({
    seq: i + 1, kind: 'confirmed', token: digest(i + 1), fingerprint: digest(-i - 1), expiresAt: null,
  }));
  rows[0] = confirmed(1, old);
  rows[1] = confirmed(2, removed);
  const store = openReplicaStore(path, 'create', pin, true);
  try {
    store.remember(perGroup);
    for (let n = 0; n < perGroup; n += 32) {
      assert.ok(performance.now() < deadline);
      store.apply({ ...delta(n, rows.slice(n, n + 32), perGroup), at: Date.now() }, Date.now);
    }
  } finally {
    store.close(Date.now());
  }
  const changes = [confirmed(perGroup + 1, current), feedItem(perGroup + 2, 'withdrawn', toHead(withdrawal))];
  const tree = createDisplayTree();
  tree.load([...rows.slice(2), ...changes]);
  const root = tree.root();
  witness.respond = q => {
    assert.ok(q.mode === 'delta' && q.after === perGroup && !q.base);
    return { data: delta(perGroup, changes), root };
  };
  return { group: { path, mode: 'existing', pin }, old, current, removed, witness };
}

async function run() {
  await using stack = new AsyncDisposableStack();
  const dir = mkdtempSync(join(tmpdir(), 'ew-groups-cost-'));
  stack.defer(() => rmSync(dir, { recursive: true, force: true }));
  const samples = [];
  const author = createOwner(); // deliberately the same owner and IDs in all pairs
  const deadline = performance.now() + 90_000;
  for (let i = 0; i < groups; i++) {
    samples.push(prepare(join(dir, 'view' + i), await source(stack), author, deadline));
  }
  const configs = samples.map(sample => sample.group);
  const begin = performance.now();
  const display = openDisplays(configs);
  const openMs = ms(performance.now() - begin);
  stack.defer(display.close);
  for (const sample of samples) assert.ok(display.proof(sample.old) === null);

  const refresh = performance.now();
  const worker = display.start();
  stack.defer(worker.stop);
  await until(() => display.stats().ready === groups, 6000);
  const refreshMs = ms(performance.now() - refresh);
  assert.ok(samples.every(sample => sample.witness.calls === 1));
  for (const { old, removed } of samples) {
    assert.ok(display.proof(old) === false && display.proof(removed) === false);
  }

  const times = [];
  let proofBytes = 0;
  for (let n = 0; n < 60; n++) {
    const selection = Array.from({ length: 5 }, (_, i) => samples[(5 * n + i) % groups]);
    const records = selection.map(sample => sample.current);
    const started = performance.now();
    const proofs = records.map(display.proof);
    times.push(performance.now() - started);
    proofBytes += Buffer.byteLength(JSON.stringify(proofs));
    for (let i = 0; i < 5; i++) {
      const body = verifyProof(selection[i].group.pin, records[i], proofs[i]);
      assert.equal(body.tip, perGroup + 2);
    }
  }
  const counts = display.stats();
  assert.ok(counts.ready === groups && counts.failures === 0 && counts.proved === 300
    && counts.blocked === 2 * groups && counts.missing === groups);
  await worker.stop();
  display.close();

  const db = configs.map(group => statSync(group.path).size);
  const restart = performance.now();
  const reopened = openDisplays(configs.toReversed());
  const reopenMs = ms(performance.now() - restart);
  stack.defer(reopened.close);
  for (const { current, old, removed } of samples) {
    assert.ok(reopened.proof(current) === null);
    assert.ok(reopened.proof(old) === false && reopened.proof(removed) === false);
  }
  assert.ok(samples.every(sample => sample.witness.calls === 1));
  times.sort((a, b) => a - b);
  const percentile = p => ms(times[Math.ceil(p * times.length) - 1]);
  return {
    groups, size, perGroup, dbBytes: sum(db), largestDbBytes: Math.max(...db),
    openMs, refreshMs, ready: counts.ready, requests: sum(samples.map(sample => sample.witness.calls)),
    feedBytes: sum(samples.map(sample => sample.witness.bytes)), failures: counts.failures,
    blocked: counts.blocked, batches: times.length, proofs: counts.proved,
    proofBytes, meanArrayBytes: Math.round(proofBytes / times.length),
    batchP50Ms: percentile(.50), batchP95Ms: percentile(.95), batchP99Ms: percentile(.99),
    reopenMs, reopenedBlocked: reopened.stats().blocked, reopenedMissing: reopened.stats().missing,
  };
}

try {
  console.log(JSON.stringify({ passed: true, ...await run() }));
} catch {
  console.log('{"passed":false}');
  process.exitCode = 1;
}
