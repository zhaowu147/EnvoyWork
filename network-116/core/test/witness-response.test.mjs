import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { readWitness, refreshWitness } from '../../transport/witness.mjs';

const { owner, privateKey } = createOwner();
const pair = pairId('https://first.invalid', 'https://second.invalid');
const key = { owner, pair, id: 'sample' };
const head = toHead(signPost({ ...key, action: 'withdraw', version: 1 }, privateKey));

const cases = {
  'truncated JSON': (res, body) => res.end(body.slice(0, -1)),
  'duplicate escaped key': (res, body) => res.end('{"he\\u0061d":null,' + body.slice(1)),
  'fraction that rounds to the signed integer': (res, body) => {
    const signed = JSON.stringify({ ...JSON.parse(body), head });
    res.end(signed.replace('"version":1', '"version":1.00000000000000001'));
  },
  'invalid UTF-8': (res, body) => res.end(Buffer.concat([Buffer.from(body), Buffer.of(0xff)])),
  'missing no-store': (res, body) => {
    res.removeHeader('Cache-Control');
    res.end(body);
  },
  'contradictory cache headers': (res, body) => {
    res.appendHeader('Cache-Control', 'public');
    res.end(body);
  },
  'unsupported encoding': (res, body) => res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(body),
  'undeclared trailing headers': (res, body) => {
    res.write(body);
    res.addTrailers({ 'X-Extra': 'trailing' });
    res.end();
  },
  'wrong media type': (res, body) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(body),
  'oversized headers': (res, body) => res.writeHead(200, { 'X-Pad': 'a'.repeat(8192) }).end(body),
  'non-200 success': (res, body) => res.writeHead(201).end(body),
  'redirect': (res, body) => res.writeHead(307, { Location: '/other' }).end(body),
  'oversized fixed length': (res, body) => res.end(body.padEnd(4097)),
  'oversized chunked body': (res, body) => {
    res.write(body);
    res.end(' '.repeat(4097 - body.length));
  },
  'connection lost before declared length': (res, body) => {
    res.writeHead(200, { 'Content-Length': body.length + 1 });
    res.write(body, () => res.destroy());
  },
  'protocol upgrade': res => res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'test' }).flushHeaders(),
  'stalled body': res => res.write('{'),
};

for (const [name, reply] of Object.entries(cases)) {
  test(`witness refuses ${name}`, { timeout: 4000 }, async t => {
    let requests = 0;
    const sockets = new Set();
    const server = createServer(async (req, res) => {
      requests++;
      if (requests > 1) return res.writeHead(500).end();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { nonce, stamp } = JSON.parse(raw);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      reply(res, JSON.stringify({ nonce, stamp, head: null }));
    });
    // Upgraded connections are not covered by server.closeAllConnections().
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await server[Symbol.asyncDispose]();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const node = `http://127.0.0.1:${server.address().port}`;
    const stamp = randomBytes(16).toString('base64url');
    await assert.rejects(readWitness({ node, stamp }, key), { code: 'UNAVAILABLE' });
    assert.equal(requests, 1);
  });
}

test('refresh allows two original checks and accepts the exact body limit', { timeout: 6000 }, async t => {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { nonce, stamp } = JSON.parse(raw);
    const body = JSON.stringify({ nonce, stamp, head });
    res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.write(body);
    setTimeout(() => res.end(' '.repeat(4096 - body.length)), 1500);
  });
  t.after(() => server[Symbol.asyncDispose]());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    stamp: randomBytes(16).toString('base64url'),
  };
  const result = await refreshWitness(pin, key);
  assert.ok(result?.signature === head.signature);
});
