// Optional, isolated 110k subscriber measurement. The synthetic signer serves
// deterministic pages on demand. It does not measure the W service or its QPS.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { feedKey, signFeed } from '../../core/feed.mjs';
import { openFeedReplica } from '../feed.mjs';

const tip = 110_000;
const hash = n => createHash('sha256').update(String(n)).digest('base64url');

function page({ mode, after }) {
  if (mode === 'delta') {
    assert.ok(after === 0 || after === tip);
    return { base: 0, tip, next: after, more: false, reset: !after, items: [] };
  }
  const next = Math.min(after + 32, tip);
  const items = [];
  for (let seq = after + 1; seq <= next; seq++) {
    items.push({ seq, token: hash(seq), fingerprint: hash(-seq), expiresAt: null, kind: 'confirmed' });
  }
  return { base: tip, tip, next, more: next < tip, reset: false, items };
}

async function measure() {
  await using stack = new AsyncDisposableStack();
  const dir = mkdtempSync(join(tmpdir(), 'ew-feed-measure-'));
  stack.defer(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'new.db');
  const { privateKey } = generateKeyPairSync('ed25519');
  const server = createServer(async (req, res) => {
    try {
      const data = [];
      for await (const part of req) data.push(part);
      const request = JSON.parse(Buffer.concat(data));
      const reply = signFeed(pin, privateKey, request, page(request), Date.now());
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    } catch { res.destroy(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stack.defer(() => { server.close(); server.closeAllConnections(); });
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port, pair: hash(0),
    stamp: randomBytes(16).toString('base64url'), key: feedKey(privateKey),
  };
  let replica = openFeedReplica({ path, mode: 'create', pin });
  stack.defer(() => replica.close());
  const started = performance.now();
  assert.ok(!(await replica.step()).ready);
  const times = [];
  for (let i = 0; i < Math.ceil(tip / 32); i++) {
    const before = performance.now();
    assert.ok(before - started < 90_000);
    const status = await replica.step();
    times.push(performance.now() - before);
    assert.ok(!status.ready && status.after === 0 && status.tip === tip);
  }
  assert.ok((await replica.step()).ready);
  const elapsedMs = Math.round(performance.now() - started);
  replica.close();
  const before = performance.now();
  replica = openFeedReplica({ path, mode: 'existing', pin });
  const openMs = Math.round(performance.now() - before);
  assert.ok(!replica.status().ready && (await replica.step()).ready);
  for (const seq of [1, 32, 33, tip / 2, tip]) assert.ok(replica.lookup(hash(seq))?.seq === seq);
  times.sort((a, b) => a - b);
  const percentile = n => Math.round(times[Math.ceil(n * times.length) - 1] * 100) / 100;
  return { tip, pages: times.length, elapsedMs, openMs, p50Ms: percentile(.5),
    p95Ms: percentile(.95), p99Ms: percentile(.99), bytes: statSync(path).size };
}

try {
  console.log(JSON.stringify({ passed: true, ...await measure() }));
} catch {
  console.log('{"passed":false}');
  process.exitCode = 1;
}
