import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { jsonHeaders, local } from './local.mjs';

const paths = ['/', '/agent/v1/SKILL.md', '/.well-known/envoywork.json'];
const key = { owner: createOwner().owner, id: 'missing' };

async function setup(t) {
  const stats = { connections: 0, requests: 0, early: 0, reads: 0 };
  const { node, server, port } = await local(t, {
    read() { stats.reads++; return { status: 'missing', record: null }; },
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  server.on('connection', () => { stats.connections++; });
  server.prependListener('request', (req, res) => {
    stats.requests++;
    req.once('end', () => {
      if (req.method === 'GET' && res.headersSent && res.statusCode === 200) stats.early++;
    });
  });

  async function send(path, headers = {}) {
    const read = path === '/v1/read';
    const req = request(node + path, {
      agent, method: read ? 'POST' : 'GET', signal: AbortSignal.timeout(3000),
      headers: read ? { ...jsonHeaders, ...headers } : headers,
    });
    const response = once(req, 'response');
    req.end(read ? JSON.stringify(key) : undefined);
    const [res] = await response;
    const chunks = [];
    for await (const data of res) chunks.push(data);
    return { status: res.statusCode, headers: res.headers, reused: req.reusedSocket,
      text: Buffer.concat(chunks).toString() };
  }
  return { send, stats, port, server };
}

for (const path of paths) {
  test('complete bodyless GET then first read on a single connection: ' + path, async t => {
    const { send, stats } = await setup(t);
    const entry = await send(path, path === '/' ? {} : { 'Content-Length': 0 });
    const read = await send('/v1/read');
    assert.equal(entry.status, 200);
    assert.equal(entry.headers['cache-control'], 'no-store');
    assert.equal(stats.early, 0);
    assert.equal(entry.headers.connection, 'keep-alive');
    assert.equal(read.reused, true);
    assert.equal(read.status, 200);
    assert.deepEqual(JSON.parse(read.text), { scope: 'local', status: 'missing', record: null });
    assert.equal(stats.connections, 1);
    assert.equal(stats.requests, 2);
    assert.equal(stats.reads, 1);
  });
}

test('explicit close ends the connection and permissions are per request', async t => {
  const { send, stats } = await setup(t);
  const response = await send('/', { Connection: 'close' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.connection, 'close');
  assert.equal((await send('/')).reused, false);
  const forbidden = await send('/v1/read', { Origin: 'null' });
  assert.equal(forbidden.reused, true);
  assert.equal(forbidden.status, 403);
  assert.equal((await send('/', { Cookie: 'synthetic' })).status, 403);
  assert.equal(stats.reads, 0);
  assert.equal((await send('/v1/read')).status, 200);
  assert.equal(stats.reads, 1);
});

test('illegal GET framing and incomplete requests cannot get successful replies', async t => {
  const { port, send, stats, server } = await setup(t);
  async function raw(tail, end = false) {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(3000, () => socket.destroy(new Error('no close')));
    const chunks = [];
    socket.on('data', chunk => chunks.push(chunk));
    const closed = once(socket, 'close');
    const message = 'GET / HTTP/1.1\r\nHost: localhost\r\n' + tail;
    if (end) socket.end(message);
    else socket.write(message);
    await closed;
    return Buffer.concat(chunks).toString();
  }
  for (const [tail, status] of [
    ['Content-Length: 2\r\n\r\nx', 400],
    ['Content-Length: 65537\r\n\r\n', 413],
    ['Transfer-Encoding: chunked\r\n\r\n', 400],
    ['Transfer-Encoding: chunked\r\nTrailer: Origin\r\n\r\n', 400],
  ]) {
    const reply = await raw(tail);
    assert.ok(reply.startsWith('HTTP/1.1 ' + status + ' '));
    assert.match(reply, /\r\nConnection: close\r\n/i);
  }
  assert.doesNotMatch(await raw('Content-Length: 0\r\n', true), /HTTP\/1\.1 2\d\d/);
  server.prependOnceListener('request', (_req, res) => res.destroy());
  await assert.rejects(send('/'), { code: 'ECONNRESET' });
  assert.equal((await send('/')).status, 200);
  assert.equal(stats.reads, 0);
});
