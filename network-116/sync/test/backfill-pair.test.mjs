// New synthetic pre-binding databases only. Exercise the actual witness CLI,
// two independently bound gateways and the operator command on loopback.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { readWitness } from '../../transport/witness.mjs';

const script = name => fileURLToPath(new URL(name, import.meta.url));
const host = '127.0.0.1';
const close = server => new Promise(resolve => server.close(resolve));

test('a historical signed post becomes checkable only after the CLI reaches both bound gateways', async () => {
  await using cleanup = new AsyncDisposableStack();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew-g4-history-')));
  cleanup.defer(() => rmSync(root, { recursive: true, force: true }));
  const staged = join(root, 'server');
  const archive = join(root, 'server.tar');
  for (const args of [['pack', archive], ['stage', archive, staged]]) {
    execFileSync(process.execPath, [script('../../ops/package.mjs'), ...args], {
      cwd: root, env: {}, timeout: 5000, stdio: 'ignore',
    });
  }
  const { openDirectory } = await import(pathToFileURL(join(staged, 'directory/index.mjs')));
  const { createGateway } = await import(pathToFileURL(join(staged, 'gateway/index.mjs')));
  const sockets = [];
  for (let i = 0; i < 3; i++) {
    const server = createServer();
    sockets.push(server);
    cleanup.defer(async () => { if (server.listening) await close(server); });
    server.listen(0, host);
    await once(server, 'listening');
  }
  const ports = sockets.map(server => server.address().port);
  const [a, b, node] = ports.map(port => 'http://' + host + ':' + port);
  const pair = pairId(a, b);
  await close(sockets[2]);
  const witness = spawn(process.execPath, [
    join(staged, 'witness/server.mjs'), '--db', join(root, 'witness'), '--mode', 'create',
    '--origin', node, '--a', a, '--b', b, '--port', String(ports[2]),
  ], { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(witness, 'close');
  cleanup.defer(async () => {
    if (witness.exitCode === null && !witness.signalCode) witness.kill('SIGTERM');
    await closed;
  });
  const lines = createInterface({ input: witness.stdout });
  const first = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
  assert.ok(first, 'witness did not start');
  const pin = { node, stamp: JSON.parse(first[0]).stamp };
  const { owner, privateKey } = createOwner();
  const key = { pair, owner, id: 'history' };
  const record = signPost({
    ...key, action: 'publish', version: 1, text: 'synthetic', audience: 'public',
    keywords: [], expiresAt: null, contact: false,
  }, privateKey);
  for (const [i, origin] of [a, b].entries()) {
    const path = join(root, 'original-' + i);
    const old = openDirectory({ path, pair });
    try { old.submit(record); } finally { old.close(); }
    const directory = openDirectory({ path, pair, existing: true, witness: pin });
    cleanup.defer(() => directory.close());
    const gateway = createGateway({ origin, peer: i ? a : b, directory });
    await close(sockets[i]);
    gateway.listen(ports[i], host);
    await once(gateway, 'listening');
    cleanup.defer(() => close(gateway));
  }
  assert.ok(await readWitness(pin, key) === null);
  const cwd = join(root, 'operator');
  mkdirSync(cwd, { mode: 0o700 });
  const cursor = join(cwd, 'progress');
  const args = [
    '--permission', '--allow-fs-read=' + staged,
    '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
    join(staged, 'sync/backfill.mjs'), '--a', a, '--b', b, '--witness', node,
    '--witness-stamp=' + pin.stamp, '--cursor', cursor, '--pages', '1',
  ];
  const run = () => new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd, env: {}, timeout: 5000 }, (error, stdout, stderr) => {
      if (error || stderr) reject(new Error('restricted backfill failed'));
      else resolve(JSON.parse(stdout));
    });
  });
  assert.deepEqual(await run(), { status: 'atTip', pages: 1, verified: 1, expired: 0, conflicts: 0 });
  assert.ok(isDeepStrictEqual(await readWitness(pin, key), toHead(record)));
  assert.equal(statSync(cursor).mode & 0o777, 0o600);
  const position = readFileSync(cursor);
  assert.deepEqual(await run(), { status: 'atTip', pages: 1, verified: 0, expired: 0, conflicts: 0 });
  assert.ok(position.equals(readFileSync(cursor)));
});
