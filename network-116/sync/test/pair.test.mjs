// Public APIs only. Real file-backed SQLite, two loopback sockets and synthetic owners.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { startSync } from '../index.mjs';

async function until(ready, maxMs = 5000) {
  const end = performance.now() + maxMs;
  while (!ready()) {
    assert.ok(performance.now() < end, 'pair did not reach expected state');
    await sleep(5);
  }
}

async function reserve() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function close(server) {
  if (!server?.listening) return;
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'ew116-pull-'));
  const ports = await Promise.all([reserve(), reserve()]);
  const origins = ports.map(s => 'http://127.0.0.1:' + s.address().port);
  const pair = pairId(...origins);
  const { owner, privateKey } = createOwner();
  const sites = origins.map((origin, index) => {
    const peer = origins[1 - index];
    return {
      origin, peer, pending: 0,
      async open(suffix = '') {
        this.directory = openDirectory({ pair, path: join(base, index + suffix + '.sqlite') });
        const server = createGateway({ directory: this.directory, origin, peer });
        this.server = server;
        server.on('request', (req, res) => {
          if (req.url !== '/v3/changes') return;
          this.pending++;
          res.once('close', () => this.pending--);
        });
        server.listen(Number(new URL(origin).port), '127.0.0.1');
        await once(server, 'listening');
      },
      start() {
        this.worker = startSync({ directory: this.directory, origin, peer });
      },
      async close() {
        await this.worker?.stop();
        await close(this.server);
        this.directory?.close();
      },
      read(id) {
        return this.directory.read({ owner, id });
      },
      submit(record) {
        const body = Buffer.from(JSON.stringify(record));
        return new Promise((resolve, reject) => {
          const req = request(origin + '/v1/submit', {
            method: 'POST', agent: false, timeout: 3000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
          }, res => {
            res.on('end', () => resolve(res.statusCode));
            res.resume();
          });
          req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
          req.on('error', reject);
          req.end(body);
        });
      },
    };
  });
  t.after(async () => {
    await Promise.all(sites.map(s => s.worker?.stop()));
    await Promise.all(sites.map(s => s.close()));
    await Promise.all(ports.map(close));
    rmSync(base, { recursive: true, force: true });
  });
  await Promise.all(ports.map(close));
  await Promise.all(sites.map(site => site.open()));

  function record(id, version, text, expiresAt = null) {
    const fields = { id, version, owner, pair };
    return signPost(text === null ? { ...fields, action: 'withdraw' } : {
      ...fields, action: 'publish', text, expiresAt, keywords: [], audience: 'public', contact: false,
    }, privateKey);
  }
  return { a: sites[0], b: sites[1], record };
}

test('paired gateways wake an idle pull on publish, reverse edit, signed conflict and withdrawal', async t => {
  const { a, b, record } = await setup(t);
  a.start();
  b.start();
  const times = [];
  async function apply(source, target, post, expected, code = 200) {
    await until(() => source.pending === 1);
    const begin = performance.now();
    assert.equal(await source.submit(post), code);
    await until(() => {
      const current = target.read(post.body.id);
      return current.status === expected && (expected === 'conflict'
        || current.record.signature === post.signature);
    });
    times.push(Math.round(performance.now() - begin));
  }
  await apply(a, b, record('hello', 1, '京都民宿'), 'active');
  assert.equal(b.directory.search({ terms: ['京都'] }).records.length, 1);
  await apply(b, a, record('hello', 2, '大阪民宿'), 'active');
  assert.equal(a.directory.search({ terms: ['京都'] }).records.length, 0);
  await apply(a, b, record('hello', 2, '另一版'), 'conflict', 409);
  assert.equal(b.read('hello').record, null);
  await apply(b, a, record('hello', 3, '澄清'), 'active');
  await apply(a, b, record('hello', 4, null), 'withdrawn');
  assert.equal(b.directory.search({ terms: ['澄清'] }).records.length, 0);
  assert.equal(a.worker.status().failures + b.worker.status().failures, 0);
  t.diagnostic('loopback submit to other local read (ms): ' + times.join(', '));
  assert.ok(times.every(ms => ms < 1000));
});

test('durable restart, expired evidence, jump and earlier signed withdrawal beat an offline newer post', async t => {
  const { a, b, record } = await setup(t);
  a.directory.submit(record('gone', 1, '京都'));
  a.directory.submit(record('old', 1, '不可留存', 1));
  for (let v = 1; v <= 3; v++) a.directory.submit(record('jump', v, '内容' + v));
  b.start();
  await until(() => b.read('jump').record?.body.version === 3);
  assert.deepEqual(b.read('old'), { status: 'expired', record: null });
  const saved = b.directory.progress('state');
  assert.ok(saved.after > 0);
  await b.close();
  a.directory.submit(record('gone', 2, null));
  await b.open();
  assert.deepEqual(b.directory.progress('state'), saved);
  b.directory.submit(record('gone', 2, '旧文'));
  b.directory.submit(record('gone', 3, '旧文重现'));
  b.start();
  a.start();
  await until(() => b.read('gone').status === 'withdrawn');
  await until(() => a.directory.progress('state').epoch !== null);
  assert.equal(a.read('gone').status, 'withdrawn');
  assert.equal(b.directory.search({ terms: ['旧文'] }).records.length, 0);
  await b.worker.stop();
  const final = b.directory.progress('withdraw');
  assert.ok(final.after > 0);
  b.start();
  await until(() => b.worker.status().batches >= 2);
  assert.deepEqual(b.directory.progress('withdraw'), final);
  assert.equal(b.worker.status().items, 0);
});

test('disconnected peer returning on the same origin with a replacement database replays from zero', async t => {
  const { a, b, record } = await setup(t);
  for (let i = 0; i < 35; i++) a.directory.submit(record('early-' + i, 1, '京都'));
  b.start();
  await until(() => b.read('early-34').status === 'active');
  const original = b.directory.progress('state');
  assert.ok(original.after >= 35);
  await a.close();
  await until(() => b.worker.status().failures > 0);
  await a.open('-replacement');
  a.directory.submit(record('fresh', 1, '大阪'));
  await until(() => b.read('fresh').status === 'active');
  const current = b.directory.progress('state');
  assert.notEqual(current.epoch, original.epoch);
  assert.ok(current.after > 0 && current.after < original.after);
  assert.equal(b.worker.status().resets, 2);
  assert.equal(b.read('early-34').status, 'active');
});

test('real idle gateway holds a request, then returns empty and checks state again', async t => {
  const { a, b } = await setup(t);
  const arrivals = [];
  a.server.on('request', req => {
    if (req.url === '/v3/changes') arrivals.push(performance.now());
  });
  b.start();
  await until(() => b.worker.status().batches >= 4, 6500);
  await b.worker.stop();
  assert.equal(b.worker.status().failures, 0);
  assert.equal(b.worker.status().items, 0);
  assert.ok(arrivals.length >= 4);
  const holding = arrivals[3] - arrivals[2];
  const interval = arrivals[3] - arrivals[1];
  assert.ok(holding >= 2900 && holding < 4500);
  t.diagnostic('empty wait to state request (ms): ' + Math.round(holding)
    + ', state to state (ms): ' + Math.round(interval));
});
