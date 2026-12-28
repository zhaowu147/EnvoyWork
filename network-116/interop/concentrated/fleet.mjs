// Adapted from interop/group-load/fleet.mjs. All seven endpoints are direct.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

const observer = join(import.meta.dirname, 'observe.mjs');
const protection = join(import.meta.dirname, 'protection.mjs');

async function site(stack, root, server, signal, name) {
  const cwd = join(root, name);
  mkdirSync(cwd, { mode: 0o700 });
  const listener = createServer(socket => socket.destroy());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = String(listener.address().port);
  const node = 'http://127.0.0.1:' + port;
  const release = async () => {
    if (listener.listening) await listener[Symbol.asyncDispose]();
  };
  stack.defer(release);

  let current;
  async function start(entry, args, monitor) {
    assert.ok(!current);
    await release();
    signal.throwIfAborted();
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server,
      '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      ...(monitor ? ['--allow-fs-read=' + monitor.file, '--import', monitor.file] : []),
      join(server, entry), '--origin', node, '--port', port, ...args,
    ], {
      cwd, env: monitor?.ports ? { GROUP_PORTS: JSON.stringify(monitor.ports) } : {},
      stdio: ['ignore', 'pipe', 'ignore', monitor ? 'ipc' : 'ignore'],
    });
    if (monitor) child.on('message', monitor.receive);
    const closed = new Promise(resolve => child.once('close', (...args) => resolve(args)));
    current = { child, closed };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const ready = once(child.stdout, 'data', { signal: deadline });
    const [line] = await Promise.race([ready, once(child, 'error'), closed]);
    assert.ok(Buffer.isBuffer(line) && line.length <= 256 && line.at(-1) === 10);
    child.stdout.resume();
    const value = line.toString().trimEnd();
    if (entry === 'server.mjs') assert.ok(value === node);
    return value;
  }

  async function stop() {
    if (!current) return;
    const { child, closed } = current;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      child.kill('SIGTERM');
      const [code, reason] = await closed;
      assert.ok(code === 0 && reason === null);
    } finally {
      clearTimeout(timeout);
      current = undefined;
    }
  }
  return {
    node, port, cwd, start, stop,
    live() {
      const child = current?.child;
      return child && child.exitCode === null && child.signalCode === null ? [{ child }] : [];
    },
  };
}

async function launchGroup(a, b, w, core, counts) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ew1:' + publicKey.export({ format: 'jwk' }).x;
  const pem = join(w.cwd, 'feed.pem');
  writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600, flag: 'wx',
  });
  const line = await w.start('witness/server.mjs', [
    '--db', 'witness.db', '--a', a.node, '--b', b.node, '--mode', 'create',
    '--feed-key', pem, '--display-roots', 'on',
  ], {
    file: protection,
    receive(name) {
      if (typeof name === 'string' && Object.hasOwn(counts, name)) counts[name]++;
    },
  });
  const { stamp } = JSON.parse(line);
  assert.ok(typeof stamp === 'string' && /^[a-zA-Z0-9_-]{21}[AQgw]$/.test(stamp));
  const pin = Object.freeze({ pair: core.pairId(a.node, b.node), node: w.node, stamp, key });
  for (const [local, peer] of [[a, b], [b, a]]) {
    await local.start('server.mjs', [
      '--peer', peer.node, '--db', 'posts.db', '--mesh', 'mesh.db',
      '--witness', pin.node, '--witness-stamp', pin.stamp,
    ]);
  }
  return { a: a.node, b: b.node, pin };
}

export async function fleet(stack, root, server, core, signal) {
  const all = [];
  for (const name of ['a0', 'b0', 'w0', 'a1', 'b1', 'w1', 'index']) {
    all.push(await site(stack, root, server, signal, name));
  }
  stack.defer(async () => {
    const stopped = await Promise.allSettled(all.map(site => site.stop()));
    assert.ok(stopped.every(result => result.status === 'fulfilled'));
  });
  const [a0, b0, w0, a1, b1, w1, index] = all;
  const protectedWrites = [0, 1].map(() => ({ accepted: 0, rejected: 0, checks: 0, heads: 0, limited: 0 }));
  const first = await launchGroup(a0, b0, w0, core, protectedWrites[0]);
  const second = await launchGroup(a1, b1, w1, core, protectedWrites[1]);
  const groups = [first, second];
  const attempts = [];
  const totals = groups.map(() => ({ feed: 0, answered: 0, bytes: 0, perItem: 0, cut: 0 }));
  const monitor = {
    file: observer,
    ports: [[a0, b0, w0], [a1, b1, w1]].map(group => group.map(s => s.port)),
    receive({ group, event, bytes }) {
      if (!totals[group] || !['feed', 'answered', 'perItem', 'cut'].includes(event)) return;
      totals[group][event]++;
      if (group === 0 && attempts.length < 256) attempts.push({ event, at: performance.now() });
      if (event === 'answered' && Number.isSafeInteger(bytes) && bytes > 0) {
        totals[group].bytes += bytes;
      }
    },
  };
  async function startIndex() {
    await index.start('server.mjs', [
      '--db', 'posts.db', '--mesh', 'index.db', '--session-limit', '8192',
      ...groups.flatMap(({ a, pin }, i) => [
        '--neighbor', a, '--display-group', 'create', 'display-' + i + '.db',
        pin.node, pin.pair, pin.stamp, pin.key,
      ]),
    ], monitor);
  }
  let sequence = 0;
  async function cut(enabled) {
    signal.throwIfAborted();
    const child = index.live()[0]?.child;
    assert.ok(child?.connected && typeof enabled === 'boolean');
    const id = ++sequence;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    await new Promise((resolve, reject) => {
      function finish(error) {
        child.off('message', receive);
        child.off('close', failed);
        deadline.removeEventListener('abort', failed);
        if (error) reject(error);
        else resolve();
      }
      function failed() { finish(new Error('CONTROL_UNAVAILABLE')); }
      function receive(message) {
        if (message.ack === id && message.enabled === enabled) finish();
      }
      child.on('message', receive);
      child.once('close', failed);
      deadline.addEventListener('abort', failed, { once: true });
      child.send({ id, enabled }, error => { if (error) failed(); });
    });
  }
  return {
    groups, index: index.node, startIndex, cut, protectedWrites, attempts,
    sites: () => all.flatMap(s => s.live()), background: totals,
  };
}
