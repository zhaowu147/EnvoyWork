import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { readWitness, refreshWitness } from '../../transport/witness.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const script = fileURLToPath(new URL('../server.mjs', import.meta.url));
const nonce = () => randomBytes(16).toString('base64url');

async function fixture(t, sites = ['http://127.0.0.1:10101', 'http://127.0.0.1:10102']) {
  const dir = await mkdtemp(join(tmpdir(), 'witness-cli-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  const node = 'http://127.0.0.1:' + port;
  const [a, b] = sites;
  await new Promise(resolve => socket.close(resolve));
  const args = ['--db', join(dir, 'fresh file'), '--origin', node, '--a', a, '--b', b,
    '--port', String(port), '--mode', 'create'];
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  });
  function start(options) {
    const child = spawn(process.execPath, [script, ...options], { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const output = [];
    lines.on('line', line => output.push(line));
    child.stderr.resume();
    return { child, closed, output, lines };
  }
  return { args, node, start, pair: pairId(a, b), dir };
}

test('CLI refuses extra, duplicate, invalid, missing options and absent existing store', async t => {
  const { args, start } = await fixture(t);
  for (const options of [[...args, '--extra', '1'], [...args, '--db', 'x'],
    args.with(-3, '01'), args.slice(0, -1), args.with(-1, 'existing')]) {
    const { closed, output } = start(options);
    assert.equal((await closed)[0], 1);
    assert.equal(output.length, 0);
  }
});

async function running(t) {
  const { args, node, start, pair } = await fixture(t);
  const { child, closed, lines } = start(args);
  const first = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
  assert.ok(first, 'startup failed');
  const { stamp } = JSON.parse(first[0]);
  return {
    pin: { node, stamp },
    key: { pair, owner: createOwner().owner, id: 'missing' },
    async stop() {
      child.kill('SIGTERM');
      assert.equal((await closed)[0], 0);
    },
  };
}

test('W keep-alive spans three seconds, respects client expiry and rejects a different instance',
  { timeout: 12000 }, async t => {
    const { pin, key, stop } = await running(t);
    const events = channel('envoywork.witness');
    const attempts = [];
    const sample = event => attempts.push([event.attempt, event.reused, event.status]);
    events.subscribe(sample);
    t.after(() => events.unsubscribe(sample));
    assert.ok(await readWitness(pin, key) === null);
    await wait(3050);
    assert.ok(await readWitness(pin, key) === null);
    // The client must release its idle connection before W's six-second limit.
    await wait(4300);
    assert.ok(await readWitness(pin, key) === null);
    await assert.rejects(readWitness({ ...pin, stamp: nonce() }, key), { code: 'UNAVAILABLE' });
    assert.deepEqual(attempts, [[1, false, 200], [1, true, 200], [1, false, 200], [1, true, 400]]);
    await stop();
  });

test('W keep-alive leaves room for new requests and releases idle sockets at shutdown',
  { timeout: 5000 }, async t => {
    const { pin, key, stop } = await running(t);
    const holders = new Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 });
    const extra = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => {
      holders.destroy();
      extra.destroy();
    });
    async function check(agent) {
      const challenge = nonce();
      const body = JSON.stringify({ ...key, stamp: pin.stamp, nonce: challenge });
      const req = request(pin.node + '/v7/check', {
        method: 'POST', agent, signal: AbortSignal.timeout(3000),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      });
      const response = once(req, 'response');
      req.end(body);
      const [res] = await response;
      const socket = res.socket;
      const closed = once(socket, 'close');
      const parts = [];
      for await (const part of res) parts.push(part);
      const data = JSON.parse(Buffer.concat(parts).toString());
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.ok(data.nonce === challenge && data.stamp === pin.stamp && data.head === null);
      return { socket, closed, connection: res.headers.connection };
    }
    const idle = await Promise.all(Array.from({ length: 64 }, () => check(holders)));
    assert.equal(new Set(idle.map(item => item.socket)).size, 64);
    assert.ok(idle.every(item => item.connection === 'keep-alive'));
    const next = await check(extra);
    assert.equal(next.connection, 'close');
    await next.closed;
    assert.ok(idle.every(item => !item.socket.destroyed));
    await stop();
    await Promise.all(idle.map(item => item.closed));
  });

test('loopback W checks, strict JSON, independent write limits and same-instance reopen',
  { timeout: 15000 }, async t => {
    const { args, node, start, pair } = await fixture(t);
    const { owner, privateKey } = createOwner();
    let original;
    for (const mode of ['create', 'existing']) {
      const { child, closed, lines, output } = start(args.with(-1, mode));
      const first = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
      assert.ok(first, 'startup failed');
      const info = JSON.parse(first[0]);
      assert.deepEqual(Object.keys(info), ['stamp']);
      const { stamp } = info;
      assert.ok(/^[A-Za-z0-9_-]{22}$/.test(stamp));
      original ??= stamp;
      assert.ok(stamp === original);
      const key = { stamp, pair, owner, id: 'synthetic' };
      async function post(path, body, headers = {}) {
        const result = await fetch(node + path, {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
        });
        assert.equal(result.headers.get('cache-control'), 'no-store');
        return { status: result.status, data: await result.json() };
      }
      async function check() {
        const challenge = nonce();
        const { status, data } = await post('/v7/check', JSON.stringify({ ...key, nonce: challenge }));
        assert.equal(status, 200);
        assert.ok(data.nonce === challenge && data.stamp === stamp && data.head === null);
      }
      await check();
      if (mode === 'create') {
        const json = JSON.stringify({ ...key, nonce: nonce() });
        for (const body of [json.replace('{', '{"\\u0069d":"duplicate",'),
          json.padEnd(4097), Buffer.concat([Buffer.from(json), Buffer.from([0xff])])]) {
          assert.equal((await post('/v7/check', body)).status, 400);
        }
        assert.equal((await post('/v7/check', json, { 'content-encoding': 'gzip' })).status, 400);
        assert.equal((await post('/v7/check?x', json)).status, 400);
        const head = toHead(signPost({ action: 'withdraw', pair, owner, id: key.id, version: 1 }, privateKey));
        const signed = JSON.stringify({ stamp, nonce: nonce(), head });
        for (const altered of ['"version":1.0', '"version":1,"version":1']) {
          assert.equal((await post('/v7/observe', signed.replace('"version":1', altered))).status, 400);
        }
        assert.equal((await post('/v7/observe', signed)).status, 200);
        const results = [];
        for (let i = 0; i < 10; i++) {
          results.push(...await Promise.all(Array.from({ length: 20 }, () => post('/v7/observe', '{}'))));
          if (results.some(r => r.status === 429)) break;
        }
        assert.ok(results.some(r => r.status === 429));
        await Promise.all(Array.from({ length: 5 }, check));
      }
      child.kill('SIGTERM');
      assert.equal((await closed)[0], 0);
      assert.equal(output.length, 1);
    }
  });

test('five real guarded posts remain verifiable on a cold W with both originals offline',
  { timeout: 15000 }, async t => {
    const reservations = [createServer(), createServer()];
    const sites = await Promise.all(reservations.map(async server => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return 'http://127.0.0.1:' + server.address().port;
    }));
    const { args, node, start, pair, dir } = await fixture(t, sites);
    await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))));
    async function launch(mode) {
      const { child, closed, lines } = start(args.with(-1, mode));
      const info = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
      assert.ok(info, 'witness did not start');
      const { stamp } = JSON.parse(info[0]);
      return {
        pin: { node, stamp },
        async stop() {
          child.kill('SIGTERM');
          assert.equal((await closed)[0], 0);
        },
      };
    }
    const original = await launch('create');
    const pin = original.pin;
    const keys = [];
    const signatures = [];
    const active = [];
    try {
      for (const [i, origin] of sites.entries()) {
        const directory = openDirectory({ path: join(dir, i + '.sqlite'), pair, witness: pin });
        const server = createGateway({ directory, origin, peer: sites[1 - i] });
        active.push({ server, directory });
        server.listen(Number(new URL(origin).port), '127.0.0.1');
        await once(server, 'listening');
      }
      for (let i = 0; i < 5; i++) {
        const { owner, privateKey } = createOwner();
        const key = { owner, pair, id: String(i) };
        const record = signPost({
          ...key, action: 'publish', version: 1, text: 'sample', keywords: [],
          audience: 'public', contact: false, expiresAt: null,
        }, privateKey);
        keys.push(key);
        signatures.push(record.signature);
        await active[0].directory.submit(record);
        assert.ok(await readWitness(pin, key) === null);
        await active[1].directory.merge({ record });
      }
      let ready = false;
      for (let i = 0; i < 40 && !ready; i++) {
        await wait(75);
        const heads = await Promise.all(keys.map(key => readWitness(pin, key)));
        ready = heads.every((value, n) => value?.signature === signatures[n]);
      }
      assert.ok(ready);
      const fresh = await Promise.all(keys.map(key => refreshWitness(pin, key)));
      assert.ok(fresh.every((value, i) => value?.signature === signatures[i]));
    } finally {
      for (const { server, directory } of active) {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
        directory.close();
      }
      await original.stop();
    }
    const cold = await launch('existing');
    assert.ok(cold.pin.stamp === pin.stamp);
    for (let i = 0; i < 60; i++) {
      const heads = await Promise.all(keys.map(key => readWitness(pin, key)));
      assert.ok(heads.every((value, n) => value?.signature === signatures[n]));
    }
    await cold.stop();
  });
