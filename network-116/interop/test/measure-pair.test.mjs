import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pairId } from '../../core/index.mjs';

const command = fileURLToPath(new URL('../measure-pair.mjs', import.meta.url));
const run = (...args) => promisify(execFile)(process.execPath, [command, ...args], {
  env: {}, timeout: 5000,
});

test('invalid arguments never probe a configured origin', async () => {
  const local = 'http://127.0.0.1:50111';
  for (const args of [
    [local, local, '1'], [local, 'https://example.invalid', '1'],
    ['http://127.0.0.1:1234/path', local, '1'], [local, 'http://127.0.0.1:50112', '0'],
  ]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.doesNotMatch(error.stderr, /example\.invalid|127\.0\.0\.1/);
      return true;
    });
  }
});

// Simulate only a refused write, never a successful replication.
async function rejectingEndpoint(t) {
  const routes = [];
  const server = createServer((req, res) => {
    req.resume();
    routes.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/') return res.end(JSON.stringify(info));
    if (req.url === '/v1/search') {
      return res.end(JSON.stringify({ scope: 'local', records: [], cursor: null }));
    }
    if (req.url === '/v1/read') {
      return res.end(JSON.stringify({ scope: 'local', status: 'missing', record: null }));
    }
    res.statusCode = 503;
    res.end(JSON.stringify({ error: 'UNAVAILABLE' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const node = 'http://127.0.0.1:' + server.address().port;
  const info = {
    network: 'EnvoyWork', version: '116', scope: 'pair', phase: 3, node,
    capabilities: ['describe', 'search', 'read', 'submit'], expiresAt: Date.now() + 60_000,
    endpoints: {
      home: node + '/', manifest: node + '/.well-known/envoywork.json', skill: node + '/agent/v1/SKILL.md',
      mcp: node + '/mcp', search: node + '/v1/search', read: node + '/v1/read', submit: node + '/v1/submit',
      changes: node + '/v3/changes',
    },
  };
  return { node, info, routes };
}

test('refusal is counted in the tail, no words go to A and no submission goes to B', async t => {
  const a = await rejectingEndpoint(t);
  const b = await rejectingEndpoint(t);
  const pair = pairId(a.node, b.node);
  Object.assign(a.info, { pair, peer: b.node });
  Object.assign(b.info, { pair, peer: a.node });
  await assert.rejects(run(a.node, b.node, '2'), error => {
    assert.equal(error.code, 1);
    const stats = JSON.parse(error.stdout);
    assert.equal(stats.failed, true);
    assert.equal(stats.publish.attempted, 1);
    assert.equal(stats.publish.skipped, 1);
    assert.equal(stats.publish.confirmed.failed, 1);
    assert.equal(stats.publish.searchAndVerify.p99, null);
    assert.equal(stats.withdraw.skipped, 2);
    assert.doesNotMatch(error.stdout + error.stderr, /ew1:|127\.0\.0\.1|民宿|京都|大阪/);
    return true;
  });
  assert.deepEqual(a.routes, ['/', '/v1/read', '/v1/submit']);
  assert.deepEqual(b.routes, ['/', '/v1/search', '/v1/read']);
});
