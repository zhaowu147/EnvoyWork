// Only hold the complete index response. Neither side of the relay receives
// a different body, a generated proof or a timing hint in the protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

async function collect(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const data of stream) {
    size += data.length;
    assert.ok(size <= max);
    chunks.push(data);
  }
  assert.ok(stream.complete);
  return Buffer.concat(chunks);
}

function search(req, data) {
  if (req.method !== 'POST') return;
  const body = JSON.parse(data);
  if (req.url === '/v6/search') return { protocol: 'http', input: body };
  if (req.url === '/mcp' && body.method === 'tools/call' && body.params.name === 'meshSearch') {
    return { protocol: 'mcp', input: body.params.arguments };
  }
}

function send(port, req, body, signal) {
  return new Promise((resolve, reject) => {
    const upstream = request({
      hostname: '127.0.0.1', port, agent: false, method: req.method, path: req.url,
      headers: req.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }, resolve);
    upstream.once('error', reject);
    upstream.end(body);
  });
}

export async function relay(stack, signal) {
  const pending = new Set();
  const cancelling = new AbortController();
  const active = AbortSignal.any([signal, cancelling.signal]);
  let port;
  let wave;
  let verify;
  let failed = false;
  let probes = 0;
  const elapsed = start => Math.round((performance.now() - start) * 100) / 100;

  async function forward(req, res) {
    const begin = performance.now();
    assert.ok(req.headers.host === new URL(node).host && port);
    const body = await collect(req, 65536);
    const query = search(req, body);
    let sample;
    if (query && wave) {
      const { input, protocol } = query;
      const method = input.mode === 'people' ? 'find' : 'lookup';
      sample = wave.find(row => row.protocol === protocol && row.method === method);
      assert.ok(sample);
      sample.forwarded++;
      assert.ok(input.display === 1 && input.limit === 5 && !('cursor' in input));
      assert.ok(!('deadline' in input) && !('timeout' in input));
    } else if (query) probes++;

    const response = await send(port, req, body, active);
    const payload = await collect(response, 512 * 1024);
    if (sample) {
      const start = performance.now();
      sample.upstreamMs = elapsed(begin);
      sample.bytes = payload.length;
      sample.http = response.statusCode;
      const parsed = JSON.parse(payload);
      let page = parsed;
      if (query.protocol === 'mcp') {
        assert.equal(parsed.result.isError, false);
        page = parsed.result.structuredContent;
        assert.deepEqual(JSON.parse(parsed.result.content[0].text), page);
      }
      sample.offered = verify(page);
      // Even if a client stopped waiting, retain this timer to observe the
      // fate of the late answer and recheck earlier results after release.
      const remaining = sample.holdMs - (performance.now() - start);
      if (remaining > 0) await delay(Math.ceil(remaining), undefined, { signal: active });
      sample.heldMs = elapsed(start);
      sample.disconnected = res.destroyed || !res.writable;
      if (sample.disconnected) return;
    }
    res.writeHead(response.statusCode, response.headers);
    res.end(payload);
  }

  const listener = createServer((req, res) => {
    if (pending.size >= 16) {
      failed = true;
      return res.destroy();
    }
    const task = forward(req, res).catch(() => {
      failed = true;
      res.destroy();
    }).finally(() => pending.delete(task));
    pending.add(task);
  });
  listener.maxConnections = 24;
  listener.setTimeout(15_000);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const node = 'http://127.0.0.1:' + listener.address().port;
  stack.defer(async () => {
    cancelling.abort();
    const closed = new Promise(resolve => listener.close(resolve));
    listener.closeAllConnections();
    await Promise.all([closed, ...pending]);
  });
  return {
    node,
    route(origin, validate) {
      const url = new URL(origin);
      assert.ok(origin === 'http://127.0.0.1:' + url.port && Number(url.port) >= 1024 && origin !== node);
      port = Number(url.port);
      verify = validate;
    },
    begin(rows) { wave = rows; },
    async drain() {
      await Promise.all([...pending]);
      assert.ok(!failed && pending.size === 0);
      return probes;
    },
  };
}
