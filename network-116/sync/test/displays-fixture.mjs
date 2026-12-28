// Controlled v9 sources for fault injection only. All requests still pass
// through the production transport, signatures and persistent subscription.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { feedKey, signFeed } from '../../core/feed.mjs';
import { signDisplay } from '../../core/display.mjs';

export const random = n => randomBytes(n).toString('base64url');

export async function until(condition, timeout = 3500) {
  const deadline = performance.now() + timeout;
  while (!condition()) {
    assert.ok(performance.now() < deadline, 'local subscription did not converge');
    await sleep(5);
  }
}

export function delta(after, items, tip = after + items.length) {
  const next = after + items.length;
  return { base: 0, next, more: next < tip, reset: false, tip, items };
}

export async function source(stack) {
  const signer = generateKeyPairSync('ed25519').privateKey;
  const state = { calls: 0, bytes: 0, respond: () => null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.ok(req.method === 'POST' && req.url === '/v9/feed');
    const query = JSON.parse(Buffer.concat(chunks));
    assert.deepEqual(Object.keys(query).sort(), ['after', 'base', 'mode', 'nonce', 'pair', 'stamp']);
    state.calls++;
    const reply = await state.respond(query);
    if (reply === null) return res.destroy();
    if (reply === undefined) return; // deliberately silent until the request deadline
    if (reply.status) {
      res.writeHead(reply.status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    const { data, root, at = Date.now() } = reply;
    const page = signFeed(state.pin, signer, query, data, at);
    const seal = data.reset || data.more || query.mode !== 'delta' ? null
      : signDisplay(state.pin, signer, { tip: data.tip, root, at });
    const body = JSON.stringify({ page, seal });
    state.bytes += Buffer.byteLength(body);
    res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stack.defer(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  state.pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    pair: random(32), stamp: random(16), key: feedKey(signer),
  };
  return state;
}
