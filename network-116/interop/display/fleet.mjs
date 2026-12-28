// Process confinement and startup follow interop/feed/sites.mjs. A uses the
// existing launcher. Only B's replication lane has a controllable relay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { openRelay } from '../../test/relay.mjs';
import { service } from '../offline/sites.mjs';

const observer = join(import.meta.dirname, 'observe.mjs');

async function reserve(stack) {
  const listener = createServer(socket => socket.destroy());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const release = async () => {
    if (listener.listening) await listener[Symbol.asyncDispose]();
  };
  stack.defer(release);
  const port = String(listener.address().port);
  return { node: 'http://127.0.0.1:' + port, port, release };
}

function processSite(stack, root, server, name, signal) {
  const cwd = join(root, name);
  mkdirSync(cwd, { mode: 0o700 });
  let current;
  async function start(entry, args, { pem, counts } = {}) {
    assert.ok(!current);
    signal.throwIfAborted();
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      ...(pem ? ['--allow-fs-read=' + pem] : []),
      ...(counts ? ['--allow-fs-read=' + observer, '--import', observer] : []),
      join(server, entry), ...args,
    ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore', counts ? 'ipc' : 'ignore'] });
    if (counts) child.on('message', name => {
      if (typeof name === 'string' && Object.hasOwn(counts, name)) counts[name]++;
    });
    const closed = new Promise(resolve => child.once('close', (...args) => resolve(args)));
    current = { child, closed };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const ready = once(child.stdout, 'data', { signal: deadline });
    const [line] = await Promise.race([ready, once(child, 'error'), closed]);
    assert.ok(Buffer.isBuffer(line) && line.length <= 256 && line.at(-1) === 10);
    child.stdout.resume();
    return line.toString().trimEnd();
  }

  async function stop() {
    if (!current) return;
    const { child, closed } = current;
    current = null;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
    } finally {
      clearTimeout(timeout);
    }
  }
  stack.defer(stop);
  return { start, stop };
}

export async function fleet(stack, root, server, signal, { mail = false } = {}) {
  const proxy = () => openRelay({ after: cleanup => stack.defer(cleanup) });
  // Both mailbox endpoints need independent delivery counters in the
  // separate contact drill. The public-search drill leaves A unproxied.
  const front = mail ? await proxy() : null;
  const left = mail ? processSite(stack, root, server, 'a', signal) : null;
  const a = mail ? { node: front.url } : await service(stack, root, 'a', signal);
  const relay = await proxy();
  const right = processSite(stack, root, server, 'b', signal);
  const b = { node: relay.url };
  const w = await reserve(stack);
  const i = await reserve(stack);
  const witness = processSite(stack, root, server, 'w', signal);
  const index = processSite(stack, root, server, 'index', signal);
  const counts = { feed: 0, answered: 0, perItem: 0 };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ew1:' + publicKey.export({ format: 'jwk' }).x;
  const pem = join(root, 'feed.pem');
  writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });

  async function startWitness(mode) {
    await w.release();
    const line = await witness.start('witness/server.mjs', [
      '--origin', w.node, '--port', w.port, '--db', 'witness.db', '--a', a.node, '--b', b.node,
      '--mode', mode, '--feed-key', pem, '--display-roots', 'on',
    ], { pem });
    const { stamp } = JSON.parse(line);
    assert.match(stamp, /^[a-zA-Z0-9_-]{21}[AQgw]$/);
    return { node: w.node, stamp };
  }

  async function startPair(pin) {
    const args = (origin, peer) => [
      '--origin', origin, '--port', '0', '--peer', peer, '--db', 'posts.db',
      '--mesh', 'mesh.db', '--witness', pin.node, '--witness-stamp', pin.stamp,
      ...(mail ? ['--mail', 'mail.db'] : []),
    ];
    if (mail) front.routeTo(await left.start('server.mjs', args(a.node, b.node)));
    else await a.start(server, { peer: b, pin });
    relay.routeTo(await right.start('server.mjs', args(b.node, a.node)));
  }

  async function startIndex(fixed, existing = false) {
    await i.release();
    const line = await index.start('server.mjs', [
      '--origin', i.node, '--port', i.port, '--db', 'posts.db', '--mesh', 'index.db',
      '--neighbor', a.node, '--display-db', 'display.db', '--display-node', fixed.node,
      '--display-pair', fixed.pair, '--display-stamp', fixed.stamp, '--display-key', fixed.key,
      ...(existing ? ['--store-mode', 'existing'] : []),
    ], { counts });
    assert.equal(line, i.node);
  }
  return {
    a: a.node, b: b.node, index: i.node, key, front, relay, counts, startPair, startIndex, startWitness,
    stopWitness: witness.stop, stopIndex: index.stop,
  };
}
