import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { pairId } from '../../../core/index.mjs';
import { connectPair } from '../index.mjs';

async function endpoint(t) {
  const paths = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(info));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const node = 'http://127.0.0.1:' + server.address().port;
  const info = {
    network: 'EnvoyWork', phase: 3, version: '116', scope: 'pair', node,
    capabilities: ['describe', 'read', 'search', 'submit'], expiresAt: Date.now() + 60_000,
    endpoints: {
      home: node + '/', skill: node + '/agent/v1/SKILL.md', manifest: node + '/.well-known/envoywork.json',
      mcp: node + '/mcp', read: node + '/v1/read', search: node + '/v1/search', submit: node + '/v1/submit',
      changes: node + '/v3/changes',
    },
  };
  function pointTo(peer) {
    info.peer = peer;
    info.pair = pairId(node, peer);
  }
  return { node, paths, info, pointTo };
}

test('only an explicit true from the host releases one request to the peer root', async t => {
  const a = await endpoint(t);
  const b = await endpoint(t);
  a.pointTo(b.node);
  b.pointTo(a.node);
  await assert.rejects(connectPair(a.node, {}), { code: 'INVALID_INPUT' });
  for (const allowPeer of [
    async () => false, async () => 'true', async () => { throw new Error('private'); },
  ]) {
    await assert.rejects(connectPair(a.node, { allowPeer }), { code: 'FORBIDDEN', message: 'FORBIDDEN' });
    assert.deepEqual(b.paths, []);
  }
  let allowed;
  const channels = await connectPair(a.node, {
    async allowPeer(peer, node) {
      allowed = [peer, node, b.paths.length];
      return true;
    },
  });
  assert.deepEqual(allowed, [b.node, a.node, 0]);
  assert.deepEqual(b.paths, ['/']);
  assert.equal(channels.local.node, a.node);
  assert.equal(channels.remote.node, b.node);
  assert.equal(channels.local.pair, channels.remote.pair);
  assert.ok(Object.isFrozen(channels));
});

test('a different peer group, false group identifier and standalone manifest all fail closed', async t => {
  const a = await endpoint(t);
  const b = await endpoint(t);
  const c = await endpoint(t);
  const options = { allowPeer: async peer => peer === b.node };
  a.pointTo(b.node);
  b.pointTo(c.node);
  await assert.rejects(connectPair(a.node, options), { code: 'UNAVAILABLE' });
  assert.deepEqual(c.paths, []);
  a.info.pair = b.info.pair;
  await assert.rejects(connectPair(a.node, options));
  a.info.phase = 1;
  a.info.scope = 'local';
  await assert.rejects(connectPair(a.node, options));
  assert.deepEqual(b.paths, ['/']);
});
