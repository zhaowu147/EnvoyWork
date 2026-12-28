import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { FILES } from '../files.mjs';
import { parseOptions } from '../run.mjs';

const origin = 'http://127.0.0.1:32002';
const peer = 'http://127.0.0.1:32001';
const paired = ['--origin', origin, '--peer', peer];
const pair = createHash('sha256').update(JSON.stringify([peer, origin])).digest('base64url');

// Real launcher, option checks, pair derivation, locks and listener. Service
// adapters observe ordering. No request ever goes to a configured origin.
function fixture(t, meshFailure = null) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-pair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(import.meta.dirname, '../..');
  for (const dir of ['ops', 'core', 'directory', 'gateway', 'sync', 'mesh']) {
    mkdirSync(join(root, dir));
  }
  const copy = file => copyFileSync(join(source, file), join(root, file));
  copy('server.mjs');
  copy('ops/run.mjs');
  for (const file of FILES) {
    if (file.startsWith('core/') && file.endsWith('.mjs')) copy(file);
  }

  writeFileSync(join(root, 'directory/index.mjs'), `
    export function openDirectory({ path, pair }) {
      process.send({ event: 'open', path, pair });
      return { close: () => process.send('closed') };
    }
  `);
  writeFileSync(join(root, 'gateway/index.mjs'), `
    import { createServer } from 'node:http';
    export function createGateway({ directory, origin, peer, mesh, batchRead, singleReadReserve, mergeReads }) {
      process.send({ event: 'gateway', origin, peer, neighbors: mesh?.neighbors });
      if (batchRead) process.send({ event: 'batch', singleReadReserve });
      if (mergeReads === true) process.send('merge enabled');
      directory.mesh = mesh;
      const server = createServer();
      server.once('listening', () => process.send('listening'));
      directory.server = server;
      return server;
    }
  `);
  writeFileSync(join(root, 'directory/mesh.mjs'), `
    export function openMeshIndex({ path }) {
      process.send({ event: 'index', path });
      return { close: () => process.send('index closed') };
    }
  `);
  writeFileSync(join(root, 'mesh/index.mjs'), `
    import { setTimeout } from 'node:timers/promises';
    const failure = ${JSON.stringify(meshFailure)};
    export function startMesh({ index, directory, origin, peer, neighbors }) {
      if (index !== directory.mesh.index || !directory.server.listening) throw new Error();
      process.send({ event: 'mesh', origin, peer, neighbors });
      if (failure === 'start') throw new Error();
      return {
        async stop() {
          await setTimeout(15);
          process.send('mesh stopped');
          if (failure === 'stop') throw new Error();
        }
      };
    }
  `);
  writeFileSync(join(root, 'sync/index.mjs'), `
    import { setImmediate } from 'node:timers/promises';
    export function startSync({ directory, origin, peer }) {
      process.send({ event: 'sync', origin, peer, listening: directory.server.listening });
      return {
        async stop() {
          await setImmediate();
          process.send('stopped');
        }
      };
    }
  `);

  const path = join(root, 'new.sqlite');
  async function run(args, signal = 'SIGTERM') {
    const child = spawn(process.execPath, ['server.mjs', '--db', path, ...args], {
      cwd: root, env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      timeout: 5_000, killSignal: 'SIGKILL',
    });
    const events = [];
    child.on('message', event => events.push(event));
    child.stdout.once('data', () => child.kill(signal));
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code, killed] = await once(child, 'close');
    assert.equal(killed, null, stderr);
    return { code, events, stderr };
  }
  return { path, run };
}

test('the CLI passes a numeric reserve to the paired gateway and defaults to zero', async t => {
  const { run } = fixture(t);
  const batch = [...paired, '--batch-read', 'on'];
  for (const amount of [0, 1, 8, 24]) {
    const args = amount ? [...batch, '--single-read-reserve', String(amount)] : batch;
    const { code, events } = await run(args);
    assert.equal(code, 0);
    assert.deepEqual(events.filter(item => item.event === 'batch'), [{ event: 'batch', singleReadReserve: amount }]);
  }
});

test('only explicit merged reads opt a paired batch gateway into waiting for overlapping work', async t => {
  const { run } = fixture(t);
  const batch = [...paired, '--batch-read', 'on', '--single-read-reserve', '8'];
  for (const enabled of [false, true]) {
    const { code, events } = await run(enabled ? [...batch, '--merge-reads', 'on'] : batch);
    assert.equal(code, 0);
    assert.equal(events.includes('merge enabled'), enabled);
    assert.deepEqual(events.find(item => item.event === 'batch'), { event: 'batch', singleReadReserve: 8 });
  }
});

test('a reserve requires a paired batch reader and a canonical positive decimal', async t => {
  const { run } = fixture(t);
  const flag = '--single-read-reserve';
  const batch = [...paired, '--batch-read', 'on'];
  for (let n = 1; n <= 24; n++) {
    const options = parseOptions(['--db', 'db', flag, String(n), ...batch]);
    assert.equal(options.singleReadReserve, n);
  }
  for (const invalid of ['0', '00', '08', '-1', '+8', '8.0', '1e1', ' 8', '8 ', '25', '100', '８']) {
    assert.throws(() => parseOptions(['--db', 'db', ...batch, flag, invalid]), { message: 'INVALID_OPTIONS' });
  }
  for (const args of [[flag, '8'], [...paired, flag, '8'], [...batch, flag], [...batch, flag, '0'],
    [...batch, flag, '08'], [...batch, flag, '25'], [...batch, flag, '8', flag, '8']]) {
    const { code, events } = await run(args);
    assert.equal(code, 1);
    assert.equal(events.length, 0);
  }
});

test('configured origin without a peer does not start sync', async t => {
  const { path, run } = fixture(t);
  const { code, events, stderr } = await run(['--origin', origin, '--alternative', peer]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(events, [
    { event: 'open', path }, { event: 'gateway', origin }, 'listening', 'closed',
  ]);
});

for (const failure of [null, 'start', 'stop']) {
  test('both receivers release their databases after ' + (failure ? 'mesh ' + failure + ' failure' : 'shutdown'), async t => {
    const { path, run } = fixture(t, failure);
    const index = path + '.mesh';
    const { code, events } = await run([...paired, '--mesh', index, '--neighbor', peer]);
    assert.equal(code, failure ? 1 : 0);
    assert.deepEqual(events, [
      { event: 'open', path, pair }, { event: 'index', path: index },
      { event: 'gateway', origin, peer, neighbors: [peer] }, 'listening',
      { event: 'sync', origin, peer, listening: true },
      { event: 'mesh', origin, peer, neighbors: [peer] },
      'stopped', ...(failure === 'start' ? [] : ['mesh stopped']), 'index closed', 'closed',
    ]);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`sync follows listening and finishes before directory close on ${signal}`, async t => {
    const { path, run } = fixture(t);
    const { code, events, stderr } = await run(paired, signal);
    assert.equal(code, 0, stderr);
    assert.deepEqual(events, [
      { event: 'open', path, pair },
      { event: 'gateway', origin, peer },
      'listening',
      { event: 'sync', origin, peer, listening: true },
      'stopped', 'closed',
    ]);
  });
}

test('peer requires two distinct canonical origins before opening a directory', async t => {
  const { run } = fixture(t);
  for (const args of [
    ['--peer', peer],
    ['--origin', origin, '--peer', origin],
    ['--origin', origin + '/', '--peer', peer],
    ['--origin', origin, '--peer', peer + '/path'],
    ['--origin', origin, '--peer', 'http://example.invalid'],
    [...paired, '--peer', peer],
  ]) {
    const { code, events, stderr } = await run(args);
    assert.equal(code, 1, stderr);
    assert.deepEqual(events, []);
  }
});

test('occupied loopback port closes the directory without starting sync', async t => {
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { path, run } = fixture(t);
  const { code, events, stderr } = await run([...paired, '--port', String(listener.address().port)]);
  assert.equal(code, 1, stderr);
  assert.deepEqual(events, [
    { event: 'open', path, pair }, { event: 'gateway', origin, peer }, 'closed',
  ]);
});
