// Optional cold-open and local proof cost, not an initial network catch-up.
// Seed the private store with synthetic rows before timing openDisplay().
import assert from 'node:assert/strict';
import { generateKeyPairSync, hash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDisplayTree, signDisplay, verifyProof } from '../../core/display.mjs';
import { feedItem, feedKey, signFeed } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openDisplay } from '../display.mjs';
import { openReplicaStore } from '../feed-store.mjs';

const size = 110_000;
const digest = n => hash('sha256', String(n), 'base64url');
const ms = n => Math.round(n * 100) / 100;

function fixture(path, pin, samples) {
  const start = performance.now();
  const store = openReplicaStore(path, 'create', pin, true);
  const rows = Array.from({ length: size }, (_, i) => ({
    seq: i + 1, token: digest(i + 1), fingerprint: digest(-i - 1), expiresAt: null, kind: 'confirmed',
  }));
  for (let i = 0; i < samples.length; i++) {
    const seq = 1 + i * 25_000;
    rows[seq - 1] = feedItem(seq, 'confirmed', toHead(samples[i]));
  }
  try {
    store.remember(size);
    for (let n = 0; n < size; n += 32) {
      assert.ok(performance.now() - start < 90_000);
      const items = rows.slice(n, n + 32);
      const next = n + items.length;
      store.apply({ tip: size, at: Date.now(), items, next, reset: false, more: next < size }, Date.now);
    }
  } finally {
    store.close(Date.now());
  }
  const tree = createDisplayTree();
  tree.load(rows);
  return tree;
}

async function run() {
  await using stack = new AsyncDisposableStack();
  const dir = mkdtempSync(join(tmpdir(), 'ew-display-cost-'));
  stack.defer(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'synthetic.db');
  const signing = generateKeyPairSync('ed25519').privateKey;
  let requests = 0;
  const server = createServer(async (req, res) => {
    try {
      requests++;
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const cursor = JSON.parse(Buffer.concat(parts));
      assert.ok(req.url === '/v9/feed' && cursor.mode === 'delta' && cursor.after === size);
      const at = Date.now();
      const tip = size + 1;
      const page = signFeed(pin, signing, cursor, {
        tip, next: tip, reset: false, base: 0, more: false, items: [change],
      }, at);
      const seal = signDisplay(pin, signing, { tip, root: tree.root(), at });
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ page, seal }));
    } catch { res.destroy(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stack.defer(() => { server.close(); server.closeAllConnections(); });
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port, pair: digest(0),
    stamp: randomBytes(16).toString('base64url'), key: feedKey(signing),
  };
  const authors = Array.from({ length: 5 }, () => createOwner());
  const post = ({ owner, privateKey }, version) => signPost({
    action: 'publish', pair: pin.pair, id: 'sample', owner, version, text: 'sample',
    expiresAt: null, audience: 'public', contact: false, keywords: [],
  }, privateKey);
  const records = authors.map(author => post(author, 1));
  const tree = fixture(path, pin, records);
  const old = records[0];
  records[0] = post(authors[0], 2);
  const change = feedItem(size + 1, 'confirmed', toHead(records[0]));
  tree.set(change);
  const begin = performance.now();
  const display = openDisplay({ path, pin, mode: 'existing' });
  stack.defer(() => display.close());
  const opened = performance.now();
  assert.ok(display.proof(old) === null);
  const worker = display.start();
  stack.defer(() => worker.stop());
  while (!display.proof(records[0])) {
    assert.ok(performance.now() - opened < 5000);
    await sleep(2);
  }
  const refreshed = performance.now();
  assert.ok(display.proof(old) === false);
  const times = [];
  let bytes = 0;
  for (let i = 0; i < 60; i++) {
    const start = performance.now();
    const proofs = records.map(display.proof);
    times.push(performance.now() - start);
    bytes += Buffer.byteLength(JSON.stringify(proofs));
    for (let j = 0; j < 5; j++) assert.equal(verifyProof(pin, records[j], proofs[j]).tip, size + 1);
  }
  assert.equal(requests, 1);
  times.sort((a, b) => a - b);
  const percentile = p => ms(times[Math.ceil(p * times.length) - 1]);
  return {
    size, dbBytes: statSync(path).size, openMs: ms(opened - begin), firstDeltaMs: ms(refreshed - opened),
    requests, batches: times.length, proofs: times.length * 5, meanArrayBytes: Math.round(bytes / times.length),
    batchP50Ms: percentile(.50), batchP95Ms: percentile(.95), batchP99Ms: percentile(.99),
  };
}

try {
  console.log(JSON.stringify({ passed: true, ...await run() }));
} catch {
  console.log('{"passed":false}');
  process.exitCode = 1;
}
