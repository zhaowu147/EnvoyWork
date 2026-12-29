// Like test/runtime.mjs and test/relay.mjs, reserve the public origins with
// loopback relays. Keep the staged CLI and the assistants entirely unmodified.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { forwardTimeout, socketTimeoutMs } from '../mesh-timeout.mjs';

async function bytes(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    assert.ok(size <= limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function action(path, body) {
  if (!body.length) return {};
  const data = JSON.parse(body);
  if (path === '/mcp') return data.params ?? {};
  if (path === '/v1/read') return { name: data.keys ? 'readBatch' : 'read', arguments: data };
  if (path === '/v6/search') return { name: 'meshSearch' };
  if (path === '/v1/search') return { name: 'search' };
  return {};
}

async function relay(site, req, res) {
  const changes = req.url === '/v3/changes' || req.url === '/v6/changes';
  if (changes) {
    if (site.paused) return res.destroy();
    site.feeds.add(res);
    res.on('close', () => site.feeds.delete(res));
  }
  const body = await bytes(req, 65536);
  const call = action(req.url, body);
  if (!changes) site.observe?.(call);
  if (!site.port || res.destroyed) return res.destroy();

  const forward = request({
    hostname: '127.0.0.1', port: site.port, path: req.url, method: req.method,
    headers: req.headers, agent: false, signal: AbortSignal.timeout(forwardTimeout(req, res, body)),
  });
  forward.on('error', () => res.destroy());
  res.on('close', () => forward.destroy());
  const response = once(forward, 'response');
  forward.end(body);
  const [upstream] = await response;
  let reply = await bytes(upstream, 4 * 1024 * 1024);
  const headers = upstream.headers;
  if (site.hold && call.name === 'readBatch') await site.hold();
  // Only the isolated negative cases alter an actual HTTP response.
  if (site.mutate && call.name === 'readBatch' && req.url === '/v1/read' && upstream.statusCode === 200) {
    const packet = JSON.parse(reply);
    site.mutate(packet);
    reply = Buffer.from(JSON.stringify(packet));
    headers['content-length'] = String(reply.length);
  }
  res.writeHead(upstream.statusCode, headers);
  res.end(reply);
}

export async function openSite(stack, root, name, signal) {
  signal.throwIfAborted();
  const folder = join(root, name);
  mkdirSync(folder, { mode: 0o700 });
  const site = { feeds: new Set(), port: null };
  const server = createServer((req, res) => {
    relay(site, req, res).catch(() => res.destroy());
  });
  server.maxConnections = 32;
  server.setTimeout(socketTimeoutMs);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  site.url = 'http://127.0.0.1:' + server.address().port;
  stack.defer(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  let running;
  const interrupt = () => {
    running?.child.kill('SIGTERM');
    server.closeAllConnections();
  };
  signal.addEventListener('abort', interrupt, { once: true });
  stack.defer(() => signal.removeEventListener('abort', interrupt));
  site.isolate = paused => {
    site.paused = paused;
    if (paused) for (const response of site.feeds) response.destroy();
  };
  site.stop = async () => {
    if (!running) return;
    const { child, closed } = running;
    running = null;
    site.port = null;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
    try { assert.deepEqual(await closed, [0, null]); } finally { clearTimeout(timer); }
  };
  stack.defer(site.stop);
  site.start = async (kit, { peer, neighbor, batch = false }) => {
    signal.throwIfAborted();
    assert.ok(!running && (!batch || (!kit.old && peer)));
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + kit.server, '--allow-fs-read=' + folder,
      '--allow-fs-write=' + folder, 'server.mjs', '--port', '0',
      '--db', join(folder, 'directory.db'), '--mesh', join(folder, 'index.db'), '--origin', site.url,
      ...(peer ? ['--peer', peer.url] : []),
      ...(neighbor ? ['--neighbor', neighbor.url] : []),
      ...(batch ? ['--batch-read', 'on'] : []),
    ], { cwd: kit.server, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    running = { child, closed };
    const ready = once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
    const [first] = await Promise.race([ready, closed]);
    assert.ok(Buffer.isBuffer(first));
    const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\n$/.exec(first.toString());
    assert.ok(match && Number(match[1]) > 1023);
    site.port = Number(match[1]);
    site.batch = batch;
  };
  return site;
}
