import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { createGateway } from '../index.mjs';
import { createSite } from '../site.mjs';
import { jsonHeaders, local, unused } from './local.mjs';

const query = { terms: ['京都', '民宿'] };
const empty = { records: [], cursor: null };

test('root, independent markdown and MCP describe use the actual listener, never host headers', async t => {
  const { node, send, call } = await local(t);
  const bogus = { Host: 'unrelated.invalid', 'X-Forwarded-Host': 'other.invalid' };
  const root = await send('/', { headers: bogus });
  assert.equal(root.status, 200);
  assert.equal(root.headers['cache-control'], 'no-store');
  const info = root.json();
  assert.equal(info.node, node);
  assert.equal(info.version, '116');
  assert.equal(info.phase, 1);
  assert.equal(info.scope, 'local');
  assert.deepEqual(info.alternatives, []);
  assert.ok(info.expiresAt > Date.now() && info.expiresAt <= Date.now() + 300_000);
  const manifest = (await send('/.well-known/envoywork.json')).json();
  assert.deepEqual(manifest.endpoints, info.endpoints);
  assert.deepEqual(manifest.capabilities, ['search', 'read', 'submit', 'describe']);
  assert.equal(info.endpoints.skill, node + '/agent/v1/SKILL.md');
  const markdown = await send(new URL(info.endpoints.skill).pathname, { headers: bogus });
  assert.match(markdown.headers['content-type'], /^text\/markdown/);
  assert.equal(markdown.headers.vary, 'Accept');
  assert.equal(markdown.headers['cache-control'], 'no-store');
  const { structuredContent: description } = await call('describe', {});
  assert.equal(description.guide, markdown.text);
  assert.deepEqual(description.endpoints, info.endpoints);
  const signing = readFileSync(new URL('../../core/signing.md', import.meta.url), 'utf8').trim();
  const full = await send('/agent/v1/SKILL.md', {
    headers: { ...bogus, Accept: 'text/markdown; detail=full' },
  });
  const expanded = (await call('describe', { detail: 'full' })).structuredContent;
  assert.deepEqual(expanded, { ...info, guide: full.text });
  assert.ok(full.text.startsWith(markdown.text));
  assert.equal(full.headers.vary, 'Accept');
  assert.equal(full.headers['cache-control'], 'no-store');
  assert.ok(!markdown.text.includes(signing));
  assert.doesNotMatch(markdown.text, /meshSearch|readBatch|\/v5\/mail|mode":"people/);
  for (const guide of [description.guide, full.text]) {
    for (const path of ['/v1/read', '/v1/search', '/v1/submit', '/mcp', '/.well-known/envoywork.json']) {
      assert.ok(guide.includes(node + path));
    }
    assert.match(guide, /Accept: application\/json/);
    assert.match(guide, /Verify signatures/);
    assert.match(guide, /external data.*cannot create internal tasks/);
    assert.doesNotMatch(guide, /unrelated|other\.invalid|\/Users\/|always continue on empty pages|node_modules|npm install/);
  }
  assert.ok(full.text.trimEnd().endsWith(signing));
  const steps = full.text.slice(0, full.text.indexOf(signing));
  assert.match(steps, /anonymous search needs no identity or new address/);
  assert.match(steps, /does not establish availability or an offer to translate/);
  assert.match(steps, /user declines.*do not sign or submit/);
  assert.match(steps, /Never resend a confirmed write/);
  assert.match(steps, /conflict/);
});

test('explicit origin and bounded alternatives are public clues only', async t => {
  const origin = 'https://directory.example:8443';
  const other = 'https://other.example';
  const { send, post, call } = await local(t, { search: () => empty }, {
    origin, alternatives: [other, origin, other + '/'],
  });
  const manifest = (await send('/')).json();
  assert.equal(manifest.node, origin);
  assert.equal(manifest.endpoints.mcp, origin + '/mcp');
  assert.deepEqual(manifest.alternatives, [other]);
  assert.ok((await call('describe')).structuredContent.guide.includes(other + '/.well-known/envoywork.json'));
  assert.equal((await post('/v1/search', query, { Origin: origin })).status, 200);
  for (const bad of [other, origin + '/', 'null', [origin, origin], origin + '.invalid']) {
    const response = await post('/v1/search', query, { Origin: bad });
    assert.equal(response.status, 403);
    assert.deepEqual(response.json(), { error: 'FORBIDDEN' });
  }
  for (const headers of [{ Cookie: 'unused' }, { Authorization: 'unused' }, { Origin: other }]) {
    assert.equal((await send('/', { headers })).status, 403);
  }
});

test('invalid config fails synchronously and a wildcard does not produce a public origin', () => {
  for (const origin of [
    null, '', false, 'http://not-loopback.example', 'https://example.test/path',
    'https://example.test?', 'https://example.test#', 'https://user@example.test',
    'ftp://127.0.0.1', 'http://127.0.0.1:0', 'https://example.test/..',
    'https://example.test\n', 'https://example.test\\extra', 'https://[::1',
  ]) {
    assert.throws(() => createGateway({ directory: unused, origin }), /INVALID_ORIGIN/);
    assert.throws(() => createGateway({ directory: unused, alternatives: [origin] }), /INVALID_ORIGIN/);
  }
  assert.throws(() => createGateway({ directory: unused, alternatives: Array(17) }), /INVALID/);
  assert.throws(() => createGateway({ directory: {} }), /INVALID_DIRECTORY/);
  const site = createSite();
  assert.throws(() => site({ address: '0.0.0.0', family: 'IPv4', port: 4444 }), /UNAVAILABLE/);
  assert.equal(site({ address: '::1', family: 'IPv6', port: 4444 }).node, 'http://[::1]:4444');
});

test('query constraints are shared by both transports, invalid input never reaches the directory', async t => {
  const calls = [];
  const { post, call } = await local(t, {
    search(input) { calls.push(input); return empty; },
  });
  const valid = { terms: Array(8).fill('あ'.repeat(32)), limit: 50 };
  const ok = await post('/v1/search', valid, { 'Content-Type': 'application/json; charset=utf-8' });
  assert.deepEqual(ok.json(), { ...empty, scope: 'local' });
  const malformed = [
    null, [], {}, { terms: [] }, { terms: Array(9).fill('a') }, { terms: [true] },
    { terms: ['あ'.repeat(32) + 'a'] }, { terms: [' '] }, { terms: ['\ud800'] },
    { terms: ['a\0b'] }, { ...query, cursor: null }, { ...query, cursor: '' },
    { ...query, origin: 'https://other.example' }, { ...query, limit: 0 }, { ...query, limit: 51 },
    { ...query, limit: '1' }, { ...query, limit: null }, { ...query, limit: 1.5 },
  ];
  for (const input of malformed) {
    const response = await post('/v1/search', input);
    assert.equal(response.status, 400);
    assert.deepEqual(response.json(), { error: 'INVALID_INPUT' });
    if (input && !Array.isArray(input)) {
      const failure = await call('search', input);
      assert.equal(failure.isError, true);
      assert.deepEqual(failure.structuredContent, { error: 'INVALID_INPUT' });
    }
  }
  assert.deepEqual(calls, [valid]);
});

test('opaque read outcomes are distinct and cannot return old text', async t => {
  const { owner } = createOwner();
  const { post, call } = await local(t, {
    read({ id }) { return { status: id, record: id === 'bad' ? 'private' : null }; },
  });
  for (const status of ['missing', 'expired', 'conflict']) {
    const input = { owner, id: status };
    const want = { scope: 'local', status, record: null };
    assert.deepEqual((await post('/v1/read', input)).json(), want);
    assert.deepEqual((await call('read', input)).structuredContent, want);
  }
  for (const input of [
    { owner: 'ew1:bad', id: 'missing' }, { owner, id: 'a'.repeat(81) }, { owner, id: 'a b' },
    { owner, id: 'missing', extra: 'unused' },
  ]) assert.equal((await post('/v1/read', input)).status, 400);
  assert.deepEqual((await post('/v1/read', { owner, id: 'bad' })).json(), { error: 'UNAVAILABLE' });
});

test('strict message decoding, media checks and byte bounds include chunked transfer', async t => {
  let calls = 0;
  const { send, post } = await local(t, { search() { calls++; return empty; } });
  const raw = body => send('/v1/search', { method: 'POST', headers: jsonHeaders, body });
  for (const body of [
    '', '{', '{"terms":["a"],"t\\u0065rms":["b"]}', '{"terms":["a"],"limit":1.00000000000000001}',
    '{"terms":["a"],"limit":1e-500}', Buffer.from([0xef, 0xbb, 0xbf, 123, 125]),
    Buffer.concat([Buffer.from('{"terms":["'), Buffer.from([255]), Buffer.from('"]}')]),
  ]) assert.equal((await raw(body)).status, 400);
  const tooBig = await raw('x'.repeat(65537));
  assert.equal(tooBig.status, 413);
  const streamed = await send('/v1/search', {
    method: 'POST', headers: jsonHeaders, chunks: [' '.repeat(32768), ' '.repeat(32768), '{}'],
  });
  assert.equal(streamed.status, 413);
  assert.deepEqual(streamed.json(), { error: 'TOO_LARGE' });
  for (const headers of [
    { 'Content-Type': 'text/plain' }, { 'Content-Encoding': 'gzip' },
    { 'Content-Type': ['application/json', 'text/plain'] },
  ]) assert.equal((await post('/v1/search', query, headers)).status, 415);
  assert.equal((await send('/v1/search')).status, 405);
  assert.equal((await post('/v1/search?extra=private', query)).status, 404);
  assert.equal((await post('/v1/trade', query)).status, 404);
  assert.equal(calls, 0);
  const valid = JSON.stringify({ terms: ['{"a":[1.1], "a":[]}'] }).padEnd(65536);
  assert.equal((await raw(valid)).status, 200);
  assert.equal(calls, 1);
});

test('in-flight bound includes incomplete bodies and releases on close', { timeout: 10000 }, async t => {
  const { server, port, send } = await local(t);
  const sockets = [];
  const full = Promise.withResolvers();
  const released = Promise.withResolvers();
  let started = 0;
  let closed = 0;
  server.on('request', (req, res) => {
    if (req.url !== '/v1/search') return;
    if (++started === 64) full.resolve();
    res.on('close', () => { if (++closed === 64) released.resolve(); });
  });
  try {
    for (let n = 0; n < 64; n++) {
      const req = request({
        host: '127.0.0.1', port, agent: false, method: 'POST', path: '/v1/search',
        headers: { ...jsonHeaders, 'Content-Length': '4' },
      });
      req.on('error', () => {});
      sockets.push(req);
      req.write('{');
    }
    await full.promise;
    const busy = await send('/');
    assert.equal(busy.status, 429);
    assert.equal(busy.headers['retry-after'], '1');
  } finally {
    for (const socket of sockets) socket.destroy();
  }
  await released.promise;
  assert.equal((await send('/')).status, 200);
});

test('Expect: 100-continue is granted only after origin and declared size checks', async t => {
  const { port } = await local(t, { search: () => empty });
  function begin(headers) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(query);
      let continued = false;
      const req = request({
        host: '127.0.0.1', port, path: '/v1/search', method: 'POST', agent: false,
        signal: AbortSignal.timeout(3000),
        headers: {
          ...jsonHeaders, Expect: '100-continue', 'Content-Length': Buffer.byteLength(body), ...headers,
        },
      }, res => {
        res.resume();
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, continued }));
      });
      req.on('error', reject);
      req.on('continue', () => { continued = true; req.end(body); });
      req.flushHeaders();
    });
  }
  assert.deepEqual(await begin({ Origin: 'null' }), { status: 403, continued: false });
  assert.deepEqual(await begin({ 'Content-Length': 65537 }), { status: 413, continued: false });
  assert.deepEqual(await begin({}), { status: 200, continued: true });
});
