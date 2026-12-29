// Use only the caller's staged files. Manifest checks follow interop/feed/sites.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

function manifest(folder, required) {
  let remaining = 16 * 1024 * 1024;
  function read(name, limit) {
    const file = join(folder, name);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && realpathSync(file) === file && stat.size > 0 && stat.size <= limit);
    remaining -= stat.size;
    assert.ok(remaining >= 0);
    return readFileSync(file);
  }
  const entries = new Map();
  for (const line of read('SHA256SUMS', 65536).toString().trimEnd().split('\n')) {
    const [, hash, name] = /^([a-f0-9]{64})  (\w[\w.-]*(?:\/\w[\w.-]*)*)$/.exec(line) ?? [];
    assert.ok(name && !entries.has(name));
    assert.equal(createHash('sha256').update(read(name, 1024 * 1024)).digest('hex'), hash);
    entries.set(name, hash);
  }
  assert.ok(required.every(name => entries.has(name)));
  return entries;
}

export async function packages(report) {
  const { values } = parseArgs({ options: {
    'server-root': { type: 'string' }, 'assistant-root': { type: 'string' },
  } });
  const server = realpathSync(values['server-root']);
  const assistant = realpathSync(values['assistant-root']);
  assert.notEqual(server, assistant);
  const common = ['core/index.mjs', 'core/mesh.mjs', 'core/portable.mjs'];
  const left = manifest(server, [...common, 'server.mjs', 'directory/portable.mjs', 'gateway/portable.mjs']);
  const right = manifest(assistant, [...common, 'assistant/index.mjs', 'assistant/portable/index.mjs']);
  assert.ok(!left.has('assistant/index.mjs') && !right.has('server.mjs'));
  for (const [name, hash] of right) {
    if (name.startsWith('core/')) assert.equal(left.get(name), hash);
  }
  report.files = { server: left.size, assistant: right.size };
  const load = name => import(pathToFileURL(join(assistant, name)));
  return {
    server, api: await load('assistant/index.mjs'), core: await load('core/index.mjs'),
    mesh: await load('core/mesh.mjs'), portable: await load('core/portable.mjs'),
  };
}

// Reserve all four origins before launching. Each restart uses exactly the
// same CLI, port and private directory, including the existing-only switch.
export async function site(stack, root, name, server, signal, traffic) {
  const cwd = join(root, name);
  mkdirSync(cwd, { mode: 0o700 });
  const socket = createServer(connection => connection.destroy());
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  stack.defer(() => socket.listening && socket[Symbol.asyncDispose]());
  const port = String(socket.address().port);
  const node = 'http://127.0.0.1:' + port;
  const observer = join(import.meta.dirname, 'observe.mjs');
  let active;
  let existing = false;

  async function start(neighbors = [], enabled = true) {
    signal.throwIfAborted();
    assert.ok(!active);
    if (socket.listening) await socket[Symbol.asyncDispose]();
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      '--allow-fs-read=' + observer, '--import', pathToFileURL(observer).href, join(server, 'server.mjs'),
      '--port', port, '--origin', node, '--db', 'legacy.db',
      ...(name === 'isolated' ? ['--mesh', 'legacy-mesh.db'] : []),
      ...(enabled ? ['--portable', 'portable.db'] : []),
      ...neighbors.flatMap(peer => ['--portable-neighbor', peer.node]),
      ...(existing ? ['--store-mode', 'existing'] : []),
    ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
    const closed = new Promise(resolve => child.once('close', (...result) => resolve(result)));
    active = { child, closed };
    child.on('message', event => {
      if (Object.hasOwn(traffic, event)) traffic[event]++;
      else traffic.unexpected++;
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const ready = once(child.stdout, 'data', { signal: deadline });
    const [line] = await Promise.race([ready, once(child, 'error'), closed]);
    assert.ok(Buffer.isBuffer(line));
    assert.equal(line.toString(), node + '\n');
    child.stdout.resume();
    existing = true;
  }

  async function stop() {
    if (!active) return;
    const { child, closed } = active;
    active = null;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
    } finally {
      clearTimeout(timeout);
    }
  }

  stack.defer(stop);
  return { node, start, stop };
}
