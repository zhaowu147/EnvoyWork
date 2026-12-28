// Local calibration only. Fixed synthetic data and loopback, no external target or input.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { createOwner, signPost } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { createGateway } from '../index.mjs';

const rate = 175;
const attempts = rate * 2;
const agent = new Agent({ keepAlive: true, maxSockets: 16 });
const directory = openDirectory({ path: ':memory:' });
const server = createGateway({ directory });

function seed() {
  const { owner, privateKey } = createOwner();
  for (let i = 0; i < 50; i++) {
    directory.submit(signPost({
      action: 'publish', owner, id: String(i), version: 1, text: '京都民宿' + 'a'.repeat(500),
      keywords: ['民泊'], audience: 'public', contact: false, expiresAt: null,
    }, privateKey));
  }
  return { owner, id: '0' };
}

async function exchange(path, data) {
  const headers = { 'Content-Type': 'application/json' };
  if (path === '/mcp') {
    headers.Accept = 'application/json, text/event-stream';
    if (data.method !== 'initialize') headers['MCP-Protocol-Version'] = '2025-11-25';
  }
  const req = request({
    host: '127.0.0.1', port: server.address().port, method: 'POST', path, headers,
    agent, signal: AbortSignal.timeout(5000),
  });
  const received = once(req, 'response');
  req.end(JSON.stringify(data));
  const [res] = await received;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  return { status: res.statusCode, bytes: body.length, data: body.length && JSON.parse(body) };
}

async function sample(key, i, planned) {
  const name = i % 2 === 0 ? 'search' : 'read';
  const mcp = i % 4 >= 2;
  const args = name === 'search' ? { terms: ['京都', '民泊'] } : key;
  const input = mcp ? {
    jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name, arguments: args },
  } : args;
  const result = await exchange(mcp ? '/mcp' : '/v1/' + name, input);
  const value = mcp ? result.data.result?.structuredContent : result.data;
  const ok = result.status === 200 && value?.scope === 'local'
    && (name === 'search' ? value.records?.length === 20 : value.status === 'active');
  return {
    label: (mcp ? 'mcp/' : 'http/') + name,
    ms: performance.now() - planned,
    bytes: result.bytes,
    ok,
    limited: result.status === 429 || value?.error === 'CAPACITY',
  };
}

async function measure() {
  const key = seed();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const init = await exchange('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'loopback', version: '1' },
    },
  });
  assert.equal(init.data.result.protocolVersion, '2025-11-25');
  const ack = await exchange('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(ack.status, 202);

  const pending = new Set();
  const results = [];
  const start = performance.now();
  for (let i = 0; i < attempts; i++) {
    const planned = start + i * 1000 / rate;
    if (pending.size === 16) await Promise.race(pending);
    const delay = planned - performance.now();
    if (delay > 0) await wait(delay);
    const operation = sample(key, i, Math.min(performance.now(), planned))
      .then(value => results.push(value))
      .catch(() => results.push({ label: 'transport', ms: performance.now() - planned, ok: false }))
      .finally(() => pending.delete(operation));
    pending.add(operation);
  }
  await Promise.all(pending);
  const elapsed = performance.now() - start;
  console.log({ attempts, elapsedMs: Math.round(elapsed), completedPerSecond: Math.round(attempts * 1000 / elapsed) });
  for (const [label, rows] of Object.entries(Object.groupBy(results, row => row.label))) {
    const times = rows.map(row => row.ms).sort((a, b) => a - b);
    const p = fraction => Number(times[Math.ceil(times.length * fraction) - 1].toFixed(2));
    console.log({
      label, count: rows.length, p50: p(0.5), p95: p(0.95), p99: p(0.99),
      maxBytes: Math.max(...rows.map(row => row.bytes ?? 0)),
      limited: rows.filter(row => row.limited).length,
      failed: rows.filter(row => !row.ok).length,
    });
  }
  if (results.length !== attempts || results.some(row => !row.ok)) process.exitCode = 1;
}

try {
  await measure();
} finally {
  agent.destroy();
  server.closeAllConnections();
  server.close();
  directory.close();
}
