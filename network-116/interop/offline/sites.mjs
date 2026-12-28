// The isolated process lifecycle follows drill/fleet.mjs. Unlike the large
// drill, each service reopens the same files and port several times.
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const project = resolve(import.meta.dirname, '../..');
const previous = '7ea2fac69243d5471af9ed6386382d0f4c94a50bfee8c4c9b679aeed9d8f36ec';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const load = (folder, name) => import(pathToFileURL(join(folder, name)).href);

// The caller first verifies/stages their trusted build with ops/package.mjs.
// Recheck its bounded file list and use the digest for anonymous provenance.
function catalog(folder, required) {
  const file = join(folder, 'SHA256SUMS');
  assert.ok(lstatSync(file).isFile() && lstatSync(file).size <= 65536);
  const bytes = readFileSync(file);
  const names = new Set();
  let remaining = 16 * 1024 * 1024;
  for (const line of bytes.toString().trimEnd().split('\n')) {
    const [, hash, name] = /^([a-f0-9]{64})  ([\w.-]+(?:\/[\w.-]+)*)$/.exec(line);
    assert.ok(!names.has(name) && !name.split('/').some(part => part.startsWith('.')));
    names.add(name);
    const path = join(folder, name);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && realpathSync(path) === path && stat.size <= 1024 * 1024);
    remaining -= stat.size;
    assert.ok(remaining >= 0);
    assert.equal(sha256(readFileSync(path)), hash);
  }
  assert.ok(required.every(name => names.has(name)));
  return sha256(bytes);
}

export function packages(root) {
  const { values } = parseArgs({ options: {
    server: { type: 'string' }, assistant: { type: 'string' }, g3: { type: 'string' },
  } });
  const staged = values.server !== undefined;
  assert.equal(staged, values.assistant !== undefined);
  const server = staged ? realpathSync(values.server) : project;
  const assistant = staged ? realpathSync(values.assistant) : project;
  const builds = { staged, previous };
  if (staged) {
    assert.notEqual(server, assistant);
    builds.server = catalog(server, [
      'server.mjs', 'witness/server.mjs', 'transport/witness.mjs', 'sync/backfill.mjs',
    ]);
    builds.assistant = catalog(assistant, ['assistant/index.mjs', 'core/index.mjs', 'transport/witness.mjs']);
  }
  // Only these exact frozen bytes may enter the extractor, never a path
  // supplied by an unchecked archive. No old service directory is opened.
  const file = values.g3 ?? join(project, '../output/EnvoyWork-116-g3-server.tar');
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.size <= 16 * 1024 * 1024);
  const input = readFileSync(file);
  assert.equal(sha256(input), previous);
  const old = join(root, 'g3');
  mkdirSync(old);
  execFileSync('/usr/bin/tar', ['-xf', '-'], {
    cwd: old, env: {}, input, timeout: 8000, stdio: ['pipe', 'ignore', 'ignore'],
  });
  return { server, assistant, old, builds };
}

export function backfill(root, server, a, b, pin, signal) {
  const cwd = join(root, 'operator');
  mkdirSync(cwd, { mode: 0o700 });
  const cursor = join(cwd, 'progress');
  return async function run(expected) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      join(server, 'sync/backfill.mjs'), '--a', a.node, '--b', b.node,
      '--witness', pin.node, '--witness-stamp=' + pin.stamp, '--cursor', cursor, '--pages', '1',
    ], { cwd, env: {}, signal, maxBuffer: 4096, timeout: 12_000 });
    const result = JSON.parse(stdout);
    assert.deepEqual(result, { status: 'atTip', pages: 1, verified: expected, expired: 0, conflicts: 0 });
    const stat = lstatSync(cursor);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 1024 && (stat.mode & 0o777) === 0o600);
    return { verified: result.verified, saved: readFileSync(cursor) };
  };
}

function startingLine(child, signal) {
  const ready = Promise.withResolvers();
  const fail = () => ready.reject(new Error('START'));
  const timeout = setTimeout(fail, 8000);
  let message = '';
  function read(chunk) {
    message += chunk;
    if (message.length > 256) fail();
    else if (message.includes('\n')) ready.resolve(message.split('\n')[0]);
  }
  child.stdout.setEncoding('utf8').on('data', read);
  child.stdout.on('error', fail);
  child.once('close', fail);
  child.once('error', fail);
  signal.addEventListener('abort', fail, { once: true });
  return ready.promise.finally(() => {
    clearTimeout(timeout);
    signal.removeEventListener('abort', fail);
    child.stdout.off('data', read).resume();
    child.off('close', fail);
  });
}

export async function service(stack, root, name, signal) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  const reserve = createServer(socket => socket.destroy());
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = String(reserve.address().port);
  const node = 'http://127.0.0.1:' + port;
  let active;

  async function launch(folder, entry, options) {
    assert.ok(!active);
    if (reserve.listening) await reserve[Symbol.asyncDispose]();
    signal.throwIfAborted();
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + folder, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      join(folder, entry), '--origin', node, '--port', port, ...options,
    ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise(resolve => child.once('close', (code, sig) => resolve([code, sig])));
    active = { child, closed };
    return startingLine(child, signal);
  }

  async function stop() {
    if (!active) return;
    const { child, closed } = active;
    assert.ok(child.kill('SIGTERM'));
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      assert.deepEqual(await closed, [0, null]);
    } finally {
      clearTimeout(timeout);
      active = null;
    }
  }

  stack.defer(async () => {
    if (reserve.listening) await reserve[Symbol.asyncDispose]();
    await stop();
  });
  async function start(folder, { peer, neighbor, pin, existing = false } = {}) {
    const line = await launch(folder, 'server.mjs', [
      '--db', 'posts.db', '--mesh', 'mesh.db',
      ...(peer ? ['--peer', peer.node] : []),
      ...(neighbor ? ['--neighbor', neighbor.node] : []),
      ...(pin ? ['--witness', pin.node, '--witness-stamp', pin.stamp] : []),
      ...(existing ? ['--store-mode', 'existing'] : []),
    ]);
    assert.equal(line, node);
  }
  async function witness(folder, a, b, mode, alternate = false) {
    const line = await launch(folder, 'witness/server.mjs', [
      '--db', alternate ? 'alternate.db' : 'witness.db',
      '--a', a.node, '--b', b.node, '--mode', mode,
    ]);
    const { stamp } = JSON.parse(line);
    assert.match(stamp, /^[a-zA-Z0-9_-]{21}[AQgw]$/);
    return { node, stamp };
  }
  return { node, start, witness, stop };
}
