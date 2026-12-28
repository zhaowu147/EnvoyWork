import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { startMesh } from '../index.mjs';
import { item, peer, server, until } from './helpers.mjs';

async function ports(count) {
  const held = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = createServer().listen(0, '127.0.0.1');
      held.push(server);
      await once(server, 'listening');
    }
    return held.map(s => 'http://127.0.0.1:' + s.address().port);
  } finally {
    await Promise.all(held.map(s => new Promise(resolve => s.close(resolve))));
  }
}

async function ring(t, count) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-mesh-'));
  const nodes = await ports(count);
  const all = [];
  t.after(async () => {
    await Promise.all(all.map(site => site.worker?.stop()));
    await Promise.all(all.map(({ server }) => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    })));
    for (const site of all) {
      site.directory.close();
      site.index.close();
    }
    rmSync(root, { force: true, recursive: true });
  });
  for (const [i, origin] of nodes.entries()) {
    const other = i === 0 ? peer : undefined;
    const pair = other && pairId(origin, other);
    const neighbors = [nodes[(i + count - 1) % count]];
    const directory = openDirectory({ path: ':memory:', pair });
    const path = join(root, 'index-' + i + '.sqlite');
    const index = openMeshIndex({ path });
    const server = createGateway({ origin, directory, peer: other, mesh: { index, neighbors } });
    const site = {
      origin, directory, pair, index, server, path,
      start() {
        this.worker = startMesh({ origin, directory, peer: other, index, neighbors });
      },
      changes(lane) { return index.changes({ lane, after: 0, limit: 32 }); },
      matches() { return index.search({ terms: ['synthetic'] }).records.length; },
    };
    all.push(site);
    server.listen(Number(new URL(origin).port), '127.0.0.1');
    await once(server, 'listening');
  }
  for (const site of all) site.start();
  await until(() => all.every(site => site.worker.stats().requests >= 4));
  return all;
}

test('public state crosses two actual gateways; cycle settles and a disconnected receiver catches withdrawals first', async t => {
  const [a, b, c] = await ring(t, 3);
  b.directory.submit(item('isolated', 'publish', null).record);
  const { owner, privateKey } = createOwner();
  const post = { owner, pair: a.pair, id: 'post' };
  const start = performance.now();
  a.directory.submit(signPost({
    ...post, action: 'publish', version: 1, text: 'synthetic', keywords: [],
    expiresAt: null, audience: 'public', contact: false,
  }, privateKey));
  await until(() => c.matches() === 1);
  const arrival = performance.now() - start;
  await until(() => a.index.progress(c.origin, 'state').after === 1);
  await sleep(400);
  for (const site of [a, b, c]) {
    assert.equal(site.changes('state').next, 1);
    assert.equal(site.matches(), 1);
    assert.equal(site.worker.stats().failures, 0);
  }
  assert.equal(a.worker.stats().items, 2);
  assert.equal(b.worker.stats().items, 1);
  assert.equal(c.worker.stats().items, 1);
  await c.worker.stop();
  a.directory.submit(signPost({ ...post, action: 'withdraw', version: 2 }, privateKey));
  await until(() => b.matches() === 0);
  assert.equal(c.matches(), 1);
  const resumed = performance.now();
  c.start();
  await until(() => c.changes('withdraw').items.length === 1 && c.matches() === 0);
  t.diagnostic('two-hop publication ' + arrival.toFixed(1) + ' ms, withdrawal after reconnect '
    + (performance.now() - resumed).toFixed(1) + ' ms');
  await until(() => a.index.progress(c.origin, 'withdraw').after === 1);
  for (const site of [a, b, c]) assert.equal(site.changes('withdraw').next, 1);
});

test('empty six-second hold survives the socket timeout, returns to state and cancels promptly', async t => {
  const [a, b] = await ring(t, 2);
  const started = performance.now();
  const before = b.worker.stats();
  await until(() => b.worker.stats().batches >= before.batches + 2, 8500);
  const elapsed = performance.now() - started;
  assert.ok(elapsed > 5500);
  const after = b.worker.stats();
  assert.equal(after.failures, 0);
  // The next wait may already have started if this test process was descheduled.
  assert.ok([1, 2].includes(after.requests - before.requests));
  assert.equal(after.cards, 1);
  await until(() => b.worker.stats().requests >= before.requests + 2);
  const stopping = performance.now();
  await b.worker.stop();
  assert.ok(performance.now() - stopping < 500);
  assert.equal(b.worker.stats().state, 'stopped');
  assert.equal(a.worker.stats().failures, 0);
  t.diagnostic('empty round ' + elapsed.toFixed(1) + ' ms, two response bodies '
    + (after.bytes - before.bytes) + ' bytes, cancellation ' + (performance.now() - stopping).toFixed(1) + ' ms');
});

test('the identity binding survives a real file close and rejects a replacement node on restart', async t => {
  const remote = await server(t);
  const root = mkdtempSync(join(tmpdir(), 'ew116-mesh-pin-'));
  const path = join(root, 'cache.sqlite');
  let index = openMeshIndex({ path });
  let worker;
  try {
    remote.source.state.push(item('verified'));
    worker = remote.start({ index });
    await until(() => index.progress(remote.node, 'state').after === 1);
    await worker.stop();
    index.close();
    index = openMeshIndex({ path });
    remote.rotate();
    remote.source.calls.length = 0;
    worker = remote.start({ index });
    await until(() => worker.stats().failures > 0);
    assert.equal(remote.source.calls.length, 0);
    assert.equal(index.progress(remote.node, 'state').after, 1);
    assert.equal(index.changes({ lane: 'state', after: 0, limit: 32 }).items.length, 1);
  } finally {
    await worker?.stop();
    index.close();
    rmSync(root, { force: true, recursive: true });
  }
});
