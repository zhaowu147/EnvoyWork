// Uses the loopback relay pattern from interop/governance/sites.mjs.
// Only this driver's six child processes and their temporary stores are in scope.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, lstatSync, mkdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { FILES } from '../../ops/files.mjs';
import { forwardTimeout, socketTimeoutMs } from '../mesh-timeout.mjs';

const loopback = '127.0.0.1';

function stage(root) {
  const source = resolve(import.meta.dirname, '../..');
  const code = join(root, 'runtime');
  for (const file of FILES) {
    // The gateway reads public protocol descriptions at runtime as well.
    assert.ok(/^(?:[a-z]+\/)?[a-zA-Z-]+\.(?:mjs|json|md)$/.test(file));
    mkdirSync(dirname(join(code, file)), { mode: 0o700, recursive: true });
    copyFileSync(join(source, file), join(code, file));
  }
  return code;
}

async function relay(stack, signal) {
  let port;
  let split = false;
  const feeds = new Map();
  const counts = { blockedPair: 0, blockedMesh: 0, puts: 0 };
  function reject(res, lane) {
    counts[lane]++;
    res.destroy();
  }

  async function forward(req, res) {
    const lane = req.url === '/v3/changes' ? 'blockedPair'
      : req.url === '/v6/changes' ? 'blockedMesh' : null;
    if (lane) {
      if (split) return reject(res, lane);
      feeds.set(res, lane);
      res.once('close', () => feeds.delete(res));
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) return res.destroy();
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    if (req.url === '/v5/mail' || req.url === '/mcp') {
      const input = JSON.parse(body);
      const action = req.url === '/v5/mail' ? input.action : input.params?.arguments?.action;
      if (action === 'put') counts.puts++;
    }
    if (!port || signal.aborted || res.destroyed) return res.destroy();
    const upstream = request({
      hostname: loopback, port, method: req.method, path: req.url, headers: req.headers,
      agent: false, signal: AbortSignal.timeout(forwardTimeout(req, res, body)),
    }, response => {
      response.on('error', () => res.destroy());
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    upstream.end(body);
  }

  const server = createServer((req, res) => forward(req, res).catch(() => res.destroy()));
  server.maxConnections = 32;
  server.setTimeout(socketTimeoutMs);
  server.listen(0, loopback);
  await once(server, 'listening');
  stack.defer(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return {
    url: 'http://' + loopback + ':' + server.address().port,
    counts,
    setPort(value) {
      port = value;
      if (!port) server.closeAllConnections();
    },
    isolate(value) {
      split = value;
      if (split) for (const [res, lane] of feeds) reject(res, lane);
    },
  };
}

function service(code, root, index, relays, peer, neighbors, signal) {
  const dir = join(root, 'site-' + index);
  mkdirSync(dir, { mode: 0o700 });
  const site = relays[index];
  const paths = [join(dir, 'directory.db'), join(dir, 'index.db')];
  if (peer) paths.push(join(dir, 'mail.db'));
  let current;
  let started = false;
  const files = () => paths.map(path => {
    const stat = lstatSync(path, { bigint: true });
    assert.ok(stat.isFile() && stat.nlink === 1n && stat.size > 0n);
    return stat.dev + '/' + stat.ino;
  });

  async function start() {
    signal.throwIfAborted();
    assert.ok(!current);
    if (started) files();
    const args = [
      '--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + dir, '--allow-fs-write=' + dir,
      'server.mjs', '--port', '0', '--origin', site.url, '--db', paths[0], '--mesh', paths[1],
    ];
    if (peer) args.push('--peer', peer.url, '--batch-read', 'on', '--mail', paths[2]);
    for (const neighbor of neighbors) args.push('--neighbor', neighbor.url);
    if (started) {
      args.push('--store-mode', 'existing');
      if (peer) args.push('--mail-mode', 'existing');
    }
    const child = spawn(process.execPath, args, {
      cwd: code, env: {}, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = once(child, 'close');
    current = { child, exited };
    const ready = once(child.stdout, 'data', { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    const [line] = await Promise.race([ready, exited]);
    assert.ok(Buffer.isBuffer(line));
    const port = /^http:\/\/127\.0\.0\.1:(\d{1,5})\n$/.exec(line.toString());
    assert.ok(port && Number(port[1]) > 1023 && Number(port[1]) <= 65535);
    site.setPort(Number(port[1]));
    started = true;
  }

  async function stop(crash = false) {
    if (!current) return;
    const { child, exited } = current;
    site.setPort(null);
    child.kill(crash ? 'SIGKILL' : 'SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 7000);
    try {
      const result = await exited;
      current = null;
      assert.deepEqual(result, crash ? [null, 'SIGKILL'] : [0, null]);
    } finally {
      clearTimeout(kill);
    }
  }
  return {
    ...site, files, start, stop,
    alive: () => Boolean(current && current.child.exitCode === null && current.child.signalCode === null),
    interrupt: () => { site.setPort(null); current?.child.kill('SIGTERM'); },
  };
}

export async function cluster(root, stack, signal) {
  const code = stage(root);
  const relays = [];
  for (let i = 0; i < 6; i++) relays.push(await relay(stack, signal));
  const [a, b, c, d] = relays;
  const layout = [[b, []], [a, []], [d, []], [c, []], [null, [a, c]], [null, [b, d]]];
  const sites = layout.map(([peer, neighbors], i) => service(code, root, i, relays, peer, neighbors, signal));
  const interrupt = () => sites.forEach(site => site.interrupt());
  signal.addEventListener('abort', interrupt, { once: true });
  stack.defer(async () => {
    signal.removeEventListener('abort', interrupt);
    const outcomes = await Promise.allSettled(sites.map(site => site.stop()));
    assert.ok(outcomes.every(result => result.status === 'fulfilled'));
  });
  for (const site of sites) await site.start();
  const files = sites.flatMap(site => site.files());
  assert.equal(new Set(files).size, 16);
  assert.ok(sites.every(site => site.alive()));
  return sites;
}
