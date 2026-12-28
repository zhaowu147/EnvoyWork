// The same loopback relay as the server integration suite. Only the path
// through which A pulls changes from B is cut. No responses are rewritten.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openRelay } from '../../test/relay.mjs';
import { service } from '../offline/sites.mjs';

// As in interop/offline/sites.mjs, check a trusted staged build at point of use.
// Do not invoke the legacy archive path or fall back to the working tree.
function catalog(folder, required) {
  let remaining = 16 * 1024 * 1024;
  function read(name, limit) {
    const file = join(folder, name);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && realpathSync(file) === file && stat.size > 0 && stat.size <= limit);
    remaining -= stat.size;
    assert.ok(remaining >= 0);
    return readFileSync(file);
  }
  const names = new Set();
  for (const line of read('SHA256SUMS', 65536).toString().trimEnd().split('\n')) {
    const [, digest, name] = /^([a-f0-9]{64})  (\w[\w.-]*(?:\/\w[\w.-]*)*)$/.exec(line);
    assert.ok(!names.has(name));
    names.add(name);
    assert.equal(createHash('sha256').update(read(name, 1024 * 1024)).digest('hex'), digest);
  }
  assert.ok(required.every(name => names.has(name)));
  return names.size;
}

export function packages() {
  const { values } = parseArgs({ options: {
    server: { type: 'string' }, assistant: { type: 'string' },
  } });
  const server = realpathSync(values.server);
  const assistant = realpathSync(values.assistant);
  assert.notEqual(server, assistant);
  const serverFiles = catalog(server, [
    'server.mjs', 'witness/server.mjs', 'core/feed.mjs', 'transport/feed.mjs', 'sync/feed.mjs',
  ]);
  const assistantFiles = catalog(assistant, [
    'core/index.mjs', 'assistant/index.mjs', 'transport/witness.mjs',
  ]);
  return { server, assistant, counts: { serverFiles, assistantFiles } };
}

// B needs an advertised origin distinct from its private port. W needs one
// extra read-only file. Keep both children confined to their own fresh stores.
function childSite(stack, root, name, server, signal) {
  const cwd = join(root, name);
  mkdirSync(cwd, { mode: 0o700 });
  let active;
  async function start(entry, args, key) {
    signal.throwIfAborted();
    assert.ok(!active);
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      ...(key ? ['--allow-fs-read=' + key] : []), join(server, entry), ...args,
    ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise(resolve => child.once('close', (...result) => resolve(result)));
    active = { child, closed };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const ready = once(child.stdout, 'data', { signal: deadline });
    const [line] = await Promise.race([ready, once(child, 'error'), closed]);
    assert.ok(Buffer.isBuffer(line) && line.length <= 256 && line.at(-1) === 10);
    child.stdout.resume();
    return line.toString().trimEnd();
  }
  async function stop() {
    if (!active) return;
    const { child, closed } = active;
    active = undefined;
    const kill = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
    } finally {
      clearTimeout(kill);
    }
  }
  stack.defer(stop);
  return { start, stop };
}

export async function sites(stack, root, server, signal) {
  const a = await service(stack, root, 'left', signal);
  const relay = await openRelay({ after: cleanup => stack.defer(cleanup) });
  const b = { node: relay.url };
  const right = childSite(stack, root, 'right', server, signal);
  const plain = await service(stack, root, 'disabled', signal);
  const node = plain.node;
  const w = childSite(stack, root, 'enabled', server, signal);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ew1:' + publicKey.export({ format: 'jwk' }).x;
  const pem = join(root, 'feed.pem');
  writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });

  async function startWitness(mode) {
    const line = await w.start('witness/server.mjs', [
      '--origin', node, '--port', new URL(node).port, '--db', 'witness.db',
      '--a', a.node, '--b', b.node, '--mode', mode, '--feed-key', pem,
    ], pem);
    const { stamp } = JSON.parse(line);
    assert.match(stamp, /^[a-zA-Z0-9_-]{21}[AQgw]$/);
    return { node, stamp };
  }

  async function startPair(pin) {
    await a.start(server, { peer: b, pin });
    relay.routeTo(await right.start('server.mjs', [
      '--origin', b.node, '--port', '0', '--peer', a.node, '--db', 'posts.db',
      '--mesh', 'mesh.db', '--witness', pin.node, '--witness-stamp', pin.stamp,
    ]));
  }

  async function legacy() {
    const pin = await plain.witness(server, a, b, 'create');
    return { pin, stop: plain.stop };
  }

  return { a, b, relay, key, legacy, startWitness, startPair, stopWitness: w.stop };
}
