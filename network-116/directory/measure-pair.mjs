// Isolated two-file sample through public directory APIs. It measures
// persistence and replay only, not HTTP, polling or two-node confirmation.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createOwner, pairId, signPost } from '../core/index.mjs';
import { openDirectory } from './index.mjs';

const size = Number(process.argv[2] ?? 11_000);
assert(Number.isSafeInteger(size) && size >= 1000 && size <= 150_000);
assert(process.argv.length <= 3);
const pair = pairId('https://west.example', 'https://east.example');
const root = mkdtempSync(join(tmpdir(), 'ew116-pair-'));
const source = join(root, 'source.sqlite');
const replica = join(root, 'replica.sqlite');
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
let a;
let b;

function pull(lane) {
  const started = performance.now();
  let { after } = b.progress(lane);
  let items = 0;
  let batches = 0;
  let bytes = 0;
  const latency = [];
  for (;;) {
    const start = performance.now();
    const page = a.changes({ lane, after, limit: 32 });
    bytes += Buffer.byteLength(JSON.stringify(page));
    for (const item of page.items) b.merge(item);
    b.checkpoint({ lane, epoch: page.epoch, after: page.next });
    latency.push(elapsed(start));
    batches++;
    items += page.items.length;
    after = page.next;
    if (!page.more) break;
  }
  latency.sort((x, y) => x - y);
  const p95Ms = latency[Math.ceil(latency.length * 0.95) - 1];
  return { items, batches, bytes, p95Ms, totalMs: elapsed(started) };
}

try {
  a = openDirectory({ path: source, pair });
  b = openDirectory({ path: replica, pair });
  const started = performance.now();
  const filler = 'Synthetic material for a directory storage test. '.repeat(45);
  let identity;
  let key;
  for (let i = 0; i < size; i++) {
    if (i % 20 === 0) identity = createOwner();
    key = { owner: identity.owner, id: String(i) };
    const prefix = '京都民宿 #' + i + ' ';
    const record = signPost({
      action: 'publish', ...key, version: 1, pair,
      text: prefix + filler.slice(0, 2048 - Buffer.byteLength(prefix)),
      keywords: ['民泊運営', 'sample-' + i], audience: 'public', expiresAt: null, contact: false,
    }, identity.privateKey);
    a.submit(record);
  }
  const seedMs = elapsed(started);
  const state = pull('state');
  assert.equal(state.items, size);
  assert.equal(b.search({ terms: ['京都', '民泊'] }).records.length, 20);
  assert.deepEqual(a.read(key), b.read(key));
  a.submit(signPost({ action: 'withdraw', ...key, pair, version: 2 }, identity.privateKey));
  const withdraw = pull('withdraw');
  assert.equal(withdraw.items, 1);
  b.close();
  const restart = performance.now();
  b = openDirectory({ path: replica, pair });
  const reopenMs = elapsed(restart);
  assert.equal(b.read(key).status, 'withdrawn');
  for (const lane of ['withdraw', 'state']) {
    const { epoch, after } = b.progress(lane);
    const next = a.changes({ lane, after, limit: 32 });
    assert.equal(next.epoch, epoch);
    assert.equal(next.items.length, 0);
  }
  console.log(JSON.stringify({
    node: process.version, size, seedMs, state, withdraw, reopenMs,
    sourceBytes: statSync(source).size, replicaBytes: statSync(replica).size,
    rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
  }));
} finally {
  b?.close();
  a?.close();
  rmSync(root, { recursive: true, force: true });
}
