// G5. One historical post, two bound directories and a witness on loopback.
// Disconnect after handling, before response headers. The receiving ends
// count every attempt. Only check may retry, using a fresh challenge and
// the current state. A single successful head cannot enable display. A lost
// observation receipt must not commit the original or undo the witness veto.
// Bounded by the real client deadlines. Close all sockets and private files
// on failure too. Historical refresh and withdrawals schedule no auto jobs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openDirectory } from '../../directory/index.mjs';
import { author } from '../../directory/test/helpers.mjs';
import { createHeadReader } from '../../gateway/witness.mjs';
import { readWitness, refreshWitness } from '../../transport/witness.mjs';
import { createWitness } from '../service.mjs';
import { openStore } from '../store.mjs';

const unavailable = { code: 'UNAVAILABLE' };

// The fault is one-shot. An accidental replay would reach a healthy handler.
async function listen(servers) {
  const site = { attempts: new Map(), intercept: new Map() };
  site.count = path => site.attempts.get(path) ?? 0;
  const server = createServer(async (req, res) => {
    const path = req.url;
    site.attempts.set(path, site.count(path) + 1);
    const fault = site.intercept.get(path);
    site.intercept.delete(path);
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const reply = await site.handle(path, JSON.parse(Buffer.concat(parts).toString()));
      if (fault && await fault(res, reply)) return;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(reply));
    } catch (error) {
      if (error.code !== 'UNAVAILABLE') site.unexpected = true;
      res.writeHead(503).end();
    }
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  site.origin = 'http://127.0.0.1:' + server.address().port;
  return site;
}

async function disconnect(res) {
  await setImmediate();
  res.destroy();
  return true;
}

async function setup(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'ew-witness-fault-'));
  const servers = [];
  const directories = [];
  let store, service;
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    await service?.close();
    for (const db of directories) db.close();
    store?.close();
    tmp.remove();
  });
  const left = await listen(servers);
  const right = await listen(servers);
  const w = await listen(servers);
  t.after(() => assert.ok(![left, right, w].some(site => site.unexpected)));
  store = openStore({
    path: join(tmp.path, 'w'), mode: 'create', node: w.origin, a: left.origin, b: right.origin,
  });
  service = createWitness(store);
  w.handle = service.handle;
  const pin = { node: w.origin, stamp: store.stamp };
  const pair = store.pair;
  const { key, post, withdraw } = author('sample', pair);
  const record = post('fixture');
  for (const [site, peer] of [[left, right], [right, left]]) {
    const path = join(tmp.path, 'original-' + directories.length);
    const prior = openDirectory({ path, pair });
    try {
      prior.submit(record);
    } finally {
      prior.close();
    }
    const db = openDirectory({ path, pair, witness: pin });
    directories.push(db);
    const head = createHeadReader(db, site.origin, peer.origin, pair);
    site.handle = (path, input) => {
      assert.equal(path, '/v7/head');
      return head(input, db.read);
    };
  }
  const subject = { ...key, pair };
  return {
    w, left, right, record, db: directories[0], withdrawal: withdraw(2),
    unchanged: () => directories.every(db => db.read(key).record?.signature === record.signature),
    pending: () => store.snapshot(subject).kind === 'pending',
    refresh: () => refreshWitness(pin, subject),
    check: () => readWitness(pin, subject),
  };
}

test('lost head blocks first confirmation, lost refresh reply does not repeat double reads',
  { timeout: 10000 }, async t => {
    const { w, left, right, record, refresh, check, pending } = await setup(t);
    function counts() {
      return [w.count('/v7/refresh'), left.count('/v7/head'), right.count('/v7/head')];
    }
    right.intercept.set('/v7/head', disconnect);
    await assert.rejects(refresh(), unavailable);
    assert.deepEqual(counts(), [1, 1, 1]);
    assert.ok(pending());
    assert.ok(await check() === null);

    // An explicit new refresh succeeds at W but loses its receipt.
    w.intercept.set('/v7/refresh', disconnect);
    await assert.rejects(refresh(), unavailable);
    assert.deepEqual(counts(), [2, 2, 2]);
    assert.ok((await check())?.signature === record.signature);
  });

test('observation timeout leaves both originals unchanged and the witness veto in force',
  { timeout: 10000 }, async t => {
    const { w, record, db, withdrawal, refresh, check, unchanged } = await setup(t);
    assert.ok((await refresh())?.signature === record.signature);
    let closed;
    w.intercept.set('/v7/observe', (res, reply) => {
      assert.ok(reply.ok && unchanged());
      // No response. Only the product deadline can terminate this request.
      closed = once(res, 'close');
      return true;
    });
    await assert.rejects(db.submit(withdrawal), unavailable);
    assert.ok(closed);
    await closed;
    assert.equal(w.count('/v7/observe'), 1);
    assert.ok(unchanged());
    assert.ok(await check() === null);
    assert.ok(await refresh() === null);
    assert.equal((await db.submit(withdrawal)).status, 'withdrawn');
    assert.equal(w.count('/v7/observe'), 2);
    assert.ok(await check() === null);
  });

test('check reconnects with a fresh challenge after a lost withdrawal receipt, never returning the old head',
  { timeout: 10000 }, async t => {
    const { w, record, db, withdrawal, refresh, check, unchanged } = await setup(t);
    assert.ok((await refresh())?.signature === record.signature);
    let fresh = false;
    w.intercept.set('/v7/check', async (res, original) => {
      assert.ok(original.head?.signature === record.signature);
      w.intercept.set('/v7/observe', disconnect);
      await assert.rejects(db.submit(withdrawal), unavailable);
      w.intercept.set('/v7/check', (_res, current) => {
        fresh = current.nonce !== original.nonce;
      });
      return disconnect(res);
    });
    assert.ok(await check() === null);
    assert.ok(fresh && w.count('/v7/check') === 2);
    assert.equal(w.count('/v7/observe'), 1);
    assert.ok(unchanged());
  });
