import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { join } from 'node:path';

const random = bytes => randomBytes(bytes).toString('base64url');

// A normal readFeed returns only an authenticated body. Preserve the original
// envelope just for checking the same signed bytes against a different cursor.
export async function challenge({ node, pair, stamp }, after) {
  const sent = { pair, stamp, nonce: random(16), mode: 'delta', after, base: 0 };
  const bytes = Buffer.from(JSON.stringify(sent));
  const target = new URL(node);
  assert.equal(target.hostname, '127.0.0.1');
  const req = request({
    hostname: target.hostname, port: target.port, method: 'POST', path: '/v8/feed',
    agent: false, signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length },
  });
  const pending = once(req, 'response');
  req.on('error', () => req.destroy());
  req.end(bytes);
  const [res] = await pending;
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    assert.ok(size <= 65536);
    chunks.push(chunk);
  }
  assert.equal(res.headers['cache-control'], 'no-store');
  return { sent, status: res.statusCode, signed: JSON.parse(Buffer.concat(chunks)) };
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}

// Isolated protocol counterexamples. Unlike the production signer, this
// independent signer can deliberately sign pages with impossible sequences.
export async function counterexamples(root, openFeedReplica) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ew1:' + publicKey.export({ format: 'jwk' }).x;
  const token = random(32);
  const first = { seq: 1, kind: 'confirmed', token, fingerprint: random(32), expiresAt: null };
  const stop = { kind: 'withdrawn', fingerprint: null, expiresAt: null };
  const items = [
    { ...stop, seq: 2, token: random(32) },
    { ...stop, seq: 3, token },
    { ...stop, seq: 4, token: random(32) },
  ];
  let page;
  let calls = 0;
  const nonces = new Set();
  async function respond(req, res) {
    calls++;
    assert.equal(req.url, '/v8/feed');
    assert.equal(req.method, 'POST');
    assert.ok(Number(req.headers['content-length']) <= 4096);
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const sent = JSON.parse(Buffer.concat(data));
    assert.equal(sent.after, calls === 1 ? 0 : 1);
    assert.equal(sent.mode, 'delta');
    nonces.add(sent.nonce);
    const at = Date.now();
    const tip = calls === 1 ? 1 : 4;
    const body = ordered({
      ...pin, ...sent, v: 8, tip, next: tip, more: false, reset: false, at, until: at + 30_000, items: page,
    });
    const bytes = Buffer.from('envoywork.discovery.116.feed\n' + JSON.stringify(body));
    const signature = sign(null, bytes, privateKey).toString('base64url');
    const dataOut = Buffer.from(JSON.stringify({ body, signature }));
    res.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': dataOut.length,
    });
    res.end(dataOut);
  }

  await using stack = new AsyncDisposableStack();
  const server = createServer((req, res) => respond(req, res).catch(() => res.destroy()));
  server.maxConnections = 2;
  server.setTimeout(5000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stack.defer(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const node = 'http://127.0.0.1:' + server.address().port;
  const pin = { node, key, pair: random(32), stamp: random(16) };
  const replica = openFeedReplica({ path: join(root, 'negative.db'), mode: 'create', pin });
  stack.defer(() => replica.close());
  page = [first];
  assert.equal((await replica.step()).ready, true);
  assert.deepEqual(replica.lookup(token), first);
  const faults = {
    missingMiddle: [items[0], items[2]],
    missingLast: items.slice(0, 2),
    duplicate: [items[0], items[0], items[2]],
    outOfOrder: items.toReversed(),
  };
  for (const invalid of Object.values(faults)) {
    page = invalid;
    await assert.rejects(replica.step(), { code: 'UNAVAILABLE' });
    const status = replica.status();
    assert.equal(status.after, 1);
    assert.equal(status.tip, 1);
    assert.equal(status.ready, false);
    assert.equal(replica.lookup(token), null);
  }
  page = items;
  const recovered = await replica.step();
  assert.ok(recovered.ready && recovered.after === 4 && recovered.tip === 4);
  assert.equal(replica.lookup(token), null);
  assert.equal(calls, Object.keys(faults).length + 2);
  assert.equal(nonces.size, calls);
  return { rejected: Object.keys(faults), requests: calls, advancedOnInvalid: 0, recovered: true };
}
