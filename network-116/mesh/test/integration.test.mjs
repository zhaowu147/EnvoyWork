import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { signPortable } from '../../core/portable.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { openPortableIndex } from '../../directory/portable.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { startMesh, startPortable } from '../index.mjs';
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
      origin, directory, pair, index, server, path, waits: 0,
      start() {
        this.worker = startMesh({ origin, directory, peer: other, index, neighbors });
      },
      changes(lane) { return index.changes({ lane, after: 0, limit: 32 }); },
      matches() { return index.search({ terms: ['synthetic'] }).records.length; },
    };
    server.on('request', req => {
      if (req.url === '/v6/changes' && req.headers.prefer === 'wait=30') {
        site.waits++;
        site.waitStarted = performance.now();
      }
    });
    all.push(site);
    server.listen(Number(new URL(origin).port), '127.0.0.1');
    await once(server, 'listening');
  }
  for (const site of all) site.start();
  await until(() => all.every(site => site.waits > 0));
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
  await until(() => b.matches() === 1);
  const adjacent = performance.now() - start;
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
  await until(() => a.waits >= 2);
  await c.worker.stop();
  const removal = performance.now();
  a.directory.submit(signPost({ ...post, action: 'withdraw', version: 2 }, privateKey));
  await until(() => b.matches() === 0);
  const removed = performance.now() - removal;
  assert.equal(c.matches(), 1);
  const resumed = performance.now();
  c.start();
  await until(() => c.changes('withdraw').items.length === 1 && c.matches() === 0);
  t.diagnostic('adjacent publication ' + adjacent.toFixed(1) + ' ms, two-hop publication '
    + arrival.toFixed(1) + ' ms, adjacent withdrawal ' + removed.toFixed(1) + ' ms, withdrawal after reconnect '
    + (performance.now() - resumed).toFixed(1) + ' ms');
  await until(() => a.index.progress(c.origin, 'withdraw').after === 1);
  for (const site of [a, b, c]) assert.equal(site.changes('withdraw').next, 1);
});

test('a full 30-second wait reuses the connection, reads state and cancels the next wait promptly', async t => {
  const [a, b] = await ring(t, 2);
  const started = a.waitStarted;
  const before = b.worker.stats();
  assert.equal(before.requests - before.cards, 3);
  const positions = () => ['withdraw', 'state'].map(lane => b.index.progress(a.origin, lane));
  const saved = positions();
  await until(() => b.worker.stats().batches >= before.batches + 2, 34_000);
  const elapsed = performance.now() - started;
  assert.ok(elapsed > 29_500);
  const after = b.worker.stats();
  assert.equal(after.failures, 0);
  assert.deepEqual(positions(), saved);
  // The next wait may already have started if this test process was descheduled.
  assert.ok([1, 2].includes(after.requests - before.requests));
  assert.equal(after.cards, 1);
  await until(() => a.waits === 2);
  assert.equal(b.worker.stats().requests - b.worker.stats().cards, 5);
  const stopping = performance.now();
  await b.worker.stop();
  assert.ok(performance.now() - stopping < 500);
  assert.equal(b.worker.stats().state, 'stopped');
  assert.equal(a.worker.stats().failures, 0);
  t.diagnostic('idle wait and state read ' + elapsed.toFixed(1) + ' ms, two response bodies '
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

test('one origin serves separate feeds and a portable edit and withdrawal survive the first site going offline', async t => {
  const [a, b, c] = await ports(3);
  const root = mkdtempSync(join(tmpdir(), 'ew116-portable-'));
  const handles = new Set();
  const servers = [];
  const workers = [];
  const waits = new Set();
  const routes = new Set();
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.stop()));
    for (const site of servers) {
      site.closeAllConnections();
      if (site.listening) await new Promise(resolve => site.close(resolve));
    }
    for (const db of handles) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  function track(db) {
    handles.add(db);
    return db;
  }
  async function serve(origin, index, mesh) {
    const directory = track(openDirectory({ path: ':memory:' }));
    const gateway = createGateway({ origin, directory, mesh, portable: { index, neighbors: [] } });
    servers.push(gateway);
    gateway.on('request', req => {
      routes.add(req.url);
      if (req.url === '/v11/changes' && req.headers.prefer === 'wait=30') waits.add(origin);
    });
    gateway.listen(Number(new URL(origin).port), '127.0.0.1');
    await once(gateway, 'listening');
    return gateway;
  }
  const source = track(openPortableIndex({ path: ':memory:' }));
  const next = track(openPortableIndex({ path: ':memory:' }));
  const path = join(root, 'third.sqlite');
  let last = track(openPortableIndex({ path }));
  const legacy = track(openMeshIndex({ path: ':memory:' }));
  const mirror = track(openMeshIndex({ path: ':memory:' }));
  const first = await serve(a, source, { index: legacy, neighbors: [] });
  await serve(b, next);
  const receive = () => startPortable({ index: last, origin: c, neighbors: [b] });
  const legacyLink = startMesh({ index: mirror, origin: b, neighbors: [a] });
  const firstLink = startPortable({ index: next, origin: b, neighbors: [a] });
  const secondLink = receive();
  workers.push(legacyLink, firstLink, secondLink);
  legacy.merge(item('legacy'));
  await until(() => waits.size === 2 && mirror.progress(a, 'state').after > 0);

  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'independent' };
  const post = version => signPortable({
    ...key, action: 'publish', portable: 1, version, audience: 'public', contact: false,
    text: 'Synthetic notes', keywords: [], expiresAt: null,
  }, privateKey);
  const initial = post(1);
  const started = performance.now();
  source.submit(initial);
  await until(() => next.read(key).status === 'active');
  const adjacent = performance.now() - started;
  await until(() => last.read(key).status === 'active');
  const elapsed = performance.now() - started;
  assert.deepEqual(last.read(key).record, initial);
  assert.equal(next.search({ terms: ['synthetic'] }).records.length, 1);
  assert.equal(mirror.search({ terms: ['synthetic'] }).records.length, 1);
  assert.ok(next.progress(a, 'state').epoch.startsWith('p11_'));
  assert.ok(mirror.progress(a, 'state').epoch.startsWith('m6_'));
  assert.notEqual(legacy.key, source.key);
  await legacyLink.stop();
  await firstLink.stop();
  await new Promise(resolve => first.close(resolve));

  const updated = post(7);
  next.submit(updated);
  await until(() => last.read(key).record?.body.version === 7);
  const position = last.progress(b, 'state');
  await secondLink.stop();
  last.close();
  handles.delete(last);
  const withdrawn = signPortable({ ...key, action: 'withdraw', portable: 1, version: 3 }, privateKey);
  next.submit(withdrawn);
  last = track(openPortableIndex({ path, existing: true }));
  assert.deepEqual(last.progress(b, 'state'), position);
  const resumed = performance.now();
  workers.push(receive());
  await until(() => last.read(key).status === 'withdrawn');
  assert.deepEqual(last.read(key).record, withdrawn);
  assert.equal(last.search({ terms: ['synthetic'] }).records.length, 0);
  assert.deepEqual(routes, new Set(['/.well-known/envoywork.json', '/v6/changes', '/v11/info', '/v11/changes']));
  assert.ok(workers.every(worker => worker.stats().failures === 0));
  t.diagnostic('portable adjacent ' + adjacent.toFixed(1) + ' ms, two hops ' + elapsed.toFixed(1)
    + ' ms, withdrawal after reopening ' + (performance.now() - resumed).toFixed(1) + ' ms');
});
