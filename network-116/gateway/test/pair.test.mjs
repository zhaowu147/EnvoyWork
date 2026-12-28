import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOwner, pairId, PAIR_POST_SCHEMA, signPost, toHead } from '../../core/index.mjs';
import { createGateway } from '../index.mjs';
import { local, unused } from './local.mjs';

// The configured URLs are metadata only. The requests in local() use loopback.
const origin = 'https://a.example';
const peer = 'https://b.example';
const pair = pairId(origin, peer);
const group = { origin, peer };
const endpoint = '/v3/changes';
const query = { lane: 'state', after: 0, limit: 32 };
const blank = { epoch: '0123456789abcdef', lane: 'state', next: 0, more: false, items: [] };
const changes = () => blank;

function author() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn' };
  const sign = body => signPost({ ...key, pair, ...body }, privateKey);
  const publish = (overrides = {}) => sign({
    action: 'publish', version: 1, audience: 'public', contact: false,
    text: '京都民宿', keywords: ['民泊運営'], expiresAt: null, ...overrides,
  });
  const withdraw = sign({ action: 'withdraw', version: 2 });
  return { key, publish, withdraw };
}

test('pair requires two distinct canonical origins and a directory with changes', () => {
  for (const invalid of [
    { peer }, { origin, peer: origin }, { origin, peer: null }, { origin: origin + '/', peer },
    { origin, peer: peer + ':443' }, { origin, peer: 'http://remote.invalid' },
  ]) assert.throws(() => createGateway({ directory: { ...unused, changes }, ...invalid }));
  assert.throws(() => createGateway({ directory: unused, ...group }), /INVALID_DIRECTORY/);
});

test('three pair entries agree, use pair signing and keep changes out of MCP', async t => {
  const { send, rpc, call } = await local(t, { changes }, group);
  const home = (await send('/')).json();
  const info = (await send('/.well-known/envoywork.json')).json();
  assert.deepEqual(home, info);
  assert.equal(info.node, origin);
  assert.equal(info.peer, peer);
  assert.equal(info.pair, pair);
  assert.equal(info.phase, 3);
  assert.equal(info.version, '116');
  assert.equal(info.scope, 'pair');
  assert.equal(info.endpoints.changes, origin + endpoint);
  const guide = (await send('/agent/v1/SKILL.md')).text;
  assert.deepEqual((await call('describe', {})).structuredContent, { ...info, guide });
  const signing = readFileSync(new URL('../../core/pair.md', import.meta.url), 'utf8').trim();
  const full = await send('/agent/v1/SKILL.md', { headers: { Accept: 'text/markdown; detail=full' } });
  assert.deepEqual((await call('describe', { detail: 'full' })).structuredContent, { ...info, guide: full.text });
  assert.ok(full.text.startsWith(guide) && full.text.includes(signing) && !guide.includes(signing));
  for (const word of [origin, peer, pair, 'envoywork.discovery.116.pair', 'scope="local"', 'search terms']) {
    assert.ok(guide.includes(word));
  }
  assert.match(guide, /This site has no mailbox.*approved peer/);
  assert.doesNotMatch(full.text, /envoywork\.discovery\.116\.post/);
  const list = (await rpc('tools/list')).json().result.tools;
  assert.deepEqual(list.map(tool => tool.name).sort(), ['describe', 'read', 'search', 'submit']);
  assert.deepEqual(list.find(tool => tool.name === 'submit').inputSchema, PAIR_POST_SCHEMA);
  const attempt = await rpc('tools/call', { name: 'changes', arguments: query });
  assert.equal(attempt.json().error.code, -32602);
});

test('single and paired sites reject each other’s records before writing', async t => {
  const { publish, key } = author();
  const record = publish();
  const other = publish({ pair: pairId(origin, 'https://other.example') });
  const single = structuredClone(record);
  delete single.body.pair;
  let submits = 0;
  const methods = {
    changes,
    submit() { submits++; return { ...key, version: 1, status: 'stored' }; },
    read() { return { status: 'active', record: other }; },
    search() { return { records: [record], cursor: null }; },
  };
  const a = await local(t, methods, group);
  const b = await local(t, methods);
  for (const input of [other, single]) {
    assert.deepEqual((await a.post('/v1/submit', input)).json(), { error: 'INVALID_RECORD' });
    assert.deepEqual((await a.call('submit', input)).structuredContent, { error: 'INVALID_RECORD' });
  }
  assert.equal((await b.post('/v1/submit', record)).status, 400);
  assert.equal((await a.post('/v1/read', key)).status, 503);
  assert.equal((await b.post('/v1/search', { terms: ['京都'] })).status, 503);
  assert.equal(submits, 0);
  assert.deepEqual((await a.call('submit', record)).structuredContent,
    { ...key, version: 1, status: 'stored', scope: 'local' });
  assert.equal(submits, 1);
});

test('only paired POST accepts bounded lane cursors with no additional data', async t => {
  const calls = [];
  const methods = { changes(input) { calls.push(input); return { ...blank, next: input.after }; } };
  const a = await local(t, methods, group);
  const b = await local(t, methods);
  assert.equal((await b.post(endpoint, query)).status, 404);
  assert.equal((await a.send(endpoint)).status, 405);
  assert.equal((await a.post(endpoint + '?q=private', query)).status, 404);
  for (const input of [
    null, {}, { lane: 'state', after: 0 }, { ...query, after: -1 },
    { ...query, lane: 'all' }, { ...query, limit: 0 }, { ...query, limit: 33 },
    { ...query, terms: ['私有查询'] }, { ...query, peer: origin }, { ...query, owner: 'unused' },
  ]) {
    const result = await a.post(endpoint, input);
    assert.equal(result.status, 400);
    assert.deepEqual(result.json(), { error: 'INVALID_INPUT' });
  }
  assert.equal(calls.length, 0);
  const high = { ...query, after: Number.MAX_SAFE_INTEGER };
  const response = await a.post(endpoint, high);
  assert.deepEqual(calls, [high]);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), { ...blank, next: high.after });
});

test('signed lane batches retain epoch and sequence without scope or old text', async t => {
  const { publish, withdraw } = author();
  const record = publish();
  const expired = toHead(publish({ id: 'old', text: '过期原文', expiresAt: 1 }));
  const conflict = [toHead(publish({ id: 'fork' })), toHead(publish({ id: 'fork', text: '冲突原文' }))];
  const state = { ...blank, items: [{ record }, { expired }, { conflict }], next: 7, more: true };
  const final = { ...blank, lane: 'withdraw', items: [{ record: withdraw }], next: 1 };
  const { post } = await local(t, {
    changes({ lane }) { return lane === 'withdraw' ? final : state; },
  }, group);
  const result = await post(endpoint, query);
  assert.deepEqual(result.json(), state);
  assert.doesNotMatch(result.text, /过期原文|冲突原文/);
  assert.deepEqual((await post(endpoint, { ...query, lane: 'withdraw' })).json(), final);
});

test('bad local evidence or impossible progress fails the whole response without disclosure', async t => {
  const { publish, withdraw } = author();
  const record = publish();
  const active = toHead(record);
  const old = publish({ expiresAt: 1 });
  const unsigned = { body: { ...record.body, version: 999 }, signature: record.signature };
  const other = publish({ pair: pairId(origin, 'https://other.example') });
  let batch;
  const { post } = await local(t, { changes: () => batch }, group);
  for (batch of [
    { ...blank, more: true }, { ...blank, next: 1 }, { ...blank, epoch: 'short' },
    { ...blank, lane: 'withdraw' }, { ...blank, text: 'private' },
    { ...blank, items: [{ record }] },
    ...[
      { record: old }, { record: unsigned }, { record: withdraw }, { record: other },
      { expired: active }, { conflict: [active, active] }, { record, secret: 'private' },
      { expired: { ...toHead(old), text: old.body.text } },
    ].map(item => ({ ...blank, next: 1, items: [item] })),
  ]) {
    const response = await post(endpoint, query);
    assert.equal(response.status, 503);
    assert.deepEqual(response.json(), { error: 'UNAVAILABLE' });
  }
});
