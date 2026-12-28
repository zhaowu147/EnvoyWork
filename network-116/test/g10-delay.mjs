// Loopback transport fixture. Forward only to the runtime's own ephemeral
// backend, preserving host, request bytes, status and response bytes.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';

export const lag = 5_900;

async function collect(stream) {
  const blocks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('oversized fixture');
    blocks.push(chunk);
  }
  return Buffer.concat(blocks);
}

export async function delayedSite(t, kit, db, peer) {
  let port;
  const counts = { searches: 0, people: 0, reads: 0, submits: 0, delayed: 0, unexpected: 0 };

  function hold(path, body) {
    // One standalone handshake control. The pair uses the same guide normally.
    if (path === '/agent/v1/SKILL.md' && !peer) return true;
    if (!body.length || path === '/v3/changes') return false;
    const rpc = path === '/mcp';
    const value = JSON.parse(body);
    if (rpc && value.method !== 'tools/call') return false;
    const action = rpc ? value.params.name : path.slice('/v1/'.length);
    const input = rpc ? value.params.arguments : value;
    if (action === 'search') {
      const people = input.mode === 'people';
      counts[people ? 'people' : 'searches']++;
      const allowed = people ? ['mode', 'requestId', 'must', 'limit'] : ['terms', 'limit', 'cursor'];
      if (!Object.keys(input).every(key => allowed.includes(key))) counts.unexpected++;
      return Boolean(input.cursor) || (people ? input.must[0][0] : input.terms[0]) === 'delayed';
    }
    if (action === 'read' || action === 'readBatch') {
      counts.reads++;
      return input.id === 'slowread';
    }
    if (action === 'submit') {
      counts.submits++;
      return input.body.id === 'receipt';
    }
    return false;
  }

  async function relay(req, res) {
    if (!port) return res.destroy();
    const body = await collect(req);
    const slow = hold(req.url, body);
    const upstream = request({
      hostname: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers, agent: false,
    });
    const response = once(upstream, 'response');
    res.once('close', () => upstream.destroy());
    upstream.end(body);
    const [reply] = await response;
    const bytes = await collect(reply);
    if (res.destroyed) return;
    if (!slow || reply.statusCode !== 200) {
      res.writeHead(reply.statusCode, reply.headers);
      return res.end(bytes);
    }
    counts.delayed++;
    // Test both waiting for headers (HTTP) and consuming a partial body (MCP).
    const tail = req.url === '/mcp';
    if (tail) {
      res.writeHead(reply.statusCode, reply.headers);
      res.write(bytes.subarray(0, -1));
    }
    const timer = setTimeout(() => {
      if (!tail) res.writeHead(reply.statusCode, reply.headers);
      res.end(tail ? bytes.subarray(-1) : bytes);
    }, lag);
    res.once('close', () => clearTimeout(timer));
  }

  const server = createServer((req, res) => relay(req, res).catch(() => res.destroy()));
  server.maxConnections = 16;
  server.setTimeout(10_000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const flags = peer ? ['--peer', peer.url, '--batch-read', 'on'] : [];
  const backend = await kit.start(t, db, '--origin', url, ...flags);
  const target = new URL(backend.url);
  assert.ok(target.origin === 'http://127.0.0.1:' + target.port && Number(target.port) >= 1024);
  port = target.port;
  return { url, counts, stop: backend.stop };
}
