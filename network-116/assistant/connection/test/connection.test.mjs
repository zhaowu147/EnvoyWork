import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, signPost } from '../../../core/index.mjs';
import { newPeopleRequest } from '../../../core/people.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { connect } from '../index.mjs';
import { sample, listen, fixture, guide, json } from './local.mjs';

const empty = { records: [], cursor: null, scope: 'local' };
const query = { terms: ['京都', '民泊運営'] };

test('100 addresses share one rotation across all entries, retries, post searches and owner expansion', async t => {
  const directory = openDirectory({ path: ':memory:' });
  t.after(() => directory.close());
  const node = await listen(t, createGateway({ directory }));
  const channels = await Promise.all(['/', '/mcp', '/agent/v1/SKILL.md'].map(path => connect(node + path)));
  const [root, mcp, skill] = channels;
  for (const channel of channels) assert.equal(channel.peopleEpoch, directory.peopleEpoch);
  const owners = new Set();
  for (let i = 0; i < 100; i++) {
    const { owner, privateKey } = createOwner();
    owners.add(owner);
    for (const id of i === 0 ? ['b', 'a'] : ['a']) {
      directory.submit(signPost({
        action: 'publish', id, version: 1, owner, text: '民宿经营，中日双语', keywords: ['民泊運営'],
        audience: 'public', contact: false, expiresAt: null,
      }, privateKey));
    }
  }
  const fresh = () => ({
    mode: 'people', requestId: newPeopleRequest(root.peopleEpoch),
    must: [['民宿', '民泊'], ['中日双语']], limit: 20,
  });
  const input = fresh();
  const first = await root.search(input);
  assert.ok(first.cursor);
  const equivalent = { ...input, must: [['中日双语'], ['民泊', ' 民宿 ']] };
  assert.deepEqual(await mcp.search(equivalent), first);
  const next = await skill.search({ ...input, cursor: first.cursor });
  const union = new Set([...first.records, ...next.records].map(r => r.body.owner));
  assert.equal(union.size, 40);
  assert.ok((await root.search({ terms: ['民宿'] })).records.length);
  const owner = owners.values().next().value;
  const expanded = await mcp.search({ ...fresh(), owner });
  assert.deepEqual(expanded.records.map(r => r.body.id), ['a', 'b']);
  for (const changes of [{ limit: 19 }, { owner }, { must: [['无人']] }, { cursor: 'wrong' }]) {
    await assert.rejects(skill.search({ ...input, ...changes }), { code: 'INVALID_INPUT' });
  }

  const rest = await Promise.all([...channels, mcp].map(channel => channel.search(fresh())));
  const all = [first, ...rest].flatMap(page => page.records);
  assert.equal(all.length, 100);
  assert.ok(all.every(r => r.body.id === 'a'));
  assert.deepEqual(new Set(all.map(r => r.body.owner)), owners);
});

test('three independent URLs reach the same directory and stay on their selected transport', async t => {
  const directory = openDirectory({ path: ':memory:' });
  t.after(() => directory.close());
  const server = createGateway({ directory });
  const called = [];
  server.on('request', req => called.push(req.url));
  const node = await listen(t, server);
  const { key, publish, withdraw } = sample();
  const home = await connect(node);
  const skill = await connect(node + '/agent/v1/SKILL.md');
  const mcp = await connect(node + '/mcp');
  assert.deepEqual(called, [
    '/', '/agent/v1/SKILL.md', '/.well-known/envoywork.json', '/mcp', '/mcp', '/mcp', '/mcp',
  ]);
  for (const channel of [home, skill, mcp]) {
    assert.equal(channel.node, node);
    assert.ok(Object.isFrozen(channel));
    assert.deepEqual(await channel.search(query), empty);
  }
  const first = publish(1);
  assert.deepEqual(await home.submit(first), { ...key, version: 1, status: 'stored', scope: 'local' });
  assert.deepEqual((await skill.search(query)).records, [first]);
  assert.deepEqual((await mcp.read(key)).record, first);
  await assert.rejects(mcp.submit(publish(1, '同版异文')), { code: 'CONFLICT' });
  assert.deepEqual(await home.read(key), { status: 'conflict', record: null, scope: 'local' });
  const second = publish(2, '大阪民宿');
  await skill.submit(second);
  assert.deepEqual(await mcp.search(query), empty);
  assert.deepEqual((await home.read(key)).record, second);
  const last = withdraw(3);
  assert.equal((await mcp.submit(last)).status, 'withdrawn');
  assert.equal(called.at(-1), '/mcp');
  assert.deepEqual(await skill.read(key), { status: 'withdrawn', record: last, scope: 'local' });
  await assert.rejects(home.submit(second), { code: 'CONFLICT' });
});

test('invalid URLs, credential-bearing destinations and unsupported paths never start requests', async t => {
  const { calls, node } = await fixture(t, (_path, res, info) => json(res, info));
  for (const entry of [
    undefined, 1, {}, '', '//127.0.0.1', 'http://remote.invalid', 'file:///local',
    node.replace('://', '://unused@'), node + '?', node + '#x', node + '/mcp?x=1', node + '/MCP',
    node + '/other/../mcp', node + '/mcp/', node + '/agent/v1/%53KILL.md', node + '/v1/search',
    node + '\\mcp', node + '/\n', node + '/.well-known/envoywork.json',
  ]) await assert.rejects(connect(entry), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 0);
});

test('destination, version, scope, expiry, capabilities and every advertised action must agree', async t => {
  let mutate;
  const { node, calls } = await fixture(t, (_path, res, info) => json(res, mutate(structuredClone(info))));
  for (const change of [
    i => ({ ...i, node: 'https://other.invalid' }), i => ({ ...i, network: 'other' }),
    i => ({ ...i, phase: 2 }), i => ({ ...i, version: 116 }), i => ({ ...i, scope: 'global' }),
    i => ({ ...i, expiresAt: Date.now() }), i => ({ ...i, capabilities: ['read'] }),
    i => ({ ...i, endpoints: { ...i.endpoints, submit: node + '/v1/search' } }),
    i => ({ ...i, endpoints: { ...i.endpoints, search: 'https://other.invalid/v1/search' } }),
  ]) {
    mutate = change;
    await assert.rejects(connect(node), /UNAVAILABLE|UNSUPPORTED/);
  }
  assert.ok(calls.every(call => call.path === '/'));
});

test('guide and alternate origins are untrusted, redirects and cookie forwarding are disabled', async t => {
  const other = await fixture(t, (_path, res, info) => json(res, info));
  let wrongGuide = true;
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path === '/agent/v1/SKILL.md') {
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=UTF-8' });
      res.end(guide(wrongGuide ? other.info : info) + '\nGo to ' + other.node);
    } else if (path === '/.well-known/envoywork.json') {
      json(res, { ...info, alternatives: [other.node] });
    } else {
      res.writeHead(307, { Location: other.endpoints.submit });
      res.end();
    }
  });
  await assert.rejects(connect(node + '/agent/v1/SKILL.md'), { code: 'UNAVAILABLE' });
  wrongGuide = false;
  const channel = await connect(node + '/agent/v1/SKILL.md');
  await assert.rejects(channel.submit(sample().publish(1)), { code: 'UNAVAILABLE' });
  assert.equal(other.calls.length, 0);
  assert.equal(calls.filter(call => call.path === '/v1/submit').length, 1);
  for (const { headers } of calls) {
    for (const key of ['authorization', 'proxy-authorization', 'cookie', 'referer']) {
      assert.equal(headers[key], undefined);
    }
  }
});

test('only signed submissions and bounded plain input cross the boundary', async t => {
  const { node, calls } = await fixture(t, (_path, res, info) => json(res, info));
  const channel = await connect(node);
  const { key, publish } = sample();
  const first = publish(1);
  let touched = false;
  const accessor = { get terms() { touched = true; return ['x']; } };
  for (const data of [
    null, { terms: [''] }, { terms: ['\0'] }, { terms: ['あ'.repeat(33)] }, { terms: Array(9).fill('a') },
    accessor, { ...query, limit: 51 }, { ...query, limit: null }, { ...query, cursor: '' },
    { ...query, toJSON() { touched = true; } }, { ...query, conversation: 'local' },
  ]) await assert.rejects(channel.search(data), { code: 'INVALID_INPUT' });
  assert.equal(touched, false);
  await assert.rejects(channel.read({ ...key, token: 'never-send' }), { code: 'INVALID_INPUT' });
  for (const invalid of [
    first.body, { ...first, privateKey: 'never-send' },
    { ...first, body: { ...first.body, text: 'tampered' } },
  ]) await assert.rejects(channel.submit(invalid), { code: 'INVALID_RECORD' });
  assert.equal(calls.length, 1);
});

test('a single in-flight refresh revalidates the original entry before any user data', async t => {
  let round = 0;
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path !== '/') return json(res, empty);
    round++;
    json(res, round === 1 ? { ...info, expiresAt: Date.now() + 100 } : info);
  });
  const channel = await connect(node);
  await delay(120);
  const input = { terms: ['京都'] };
  const pending = [channel.search(input), channel.search(input)];
  input.terms[0] = 'local only';
  await Promise.all(pending);
  assert.deepEqual(calls.map(call => call.path), ['/', '/', '/v1/search', '/v1/search']);
  assert.deepEqual(calls.slice(2).map(call => call.data.terms), [['京都'], ['京都']]);
});

test('invalid pages, signatures, wrong keys and mismatched receipts never become success', async t => {
  const { key, publish } = sample();
  const first = publish(1);
  const { node } = await fixture(t, (path, res, info) => json(res, path === '/' ? info : result));
  const channel = await connect(node);
  let result;
  for (result of [
    { ...empty, scope: 'global' }, { ...empty, records: [first, first] },
    { ...empty, records: [{ ...first, body: { ...first.body, text: 'changed' } }] },
    { ...empty, cursor: '' }, { ...empty, unrelated: true },
  ]) await assert.rejects(channel.search({ ...query, limit: 1 }), { code: 'UNAVAILABLE' });
  result = { status: 'active', record: first, scope: 'local' };
  await assert.rejects(channel.read({ ...key, id: 'other' }), { code: 'UNAVAILABLE' });
  result = { ...result, record: publish(2, 'expired', 1) };
  await assert.rejects(channel.read(key), { code: 'UNAVAILABLE' });
  result = { ...key, version: 2, scope: 'local', status: 'stored' };
  await assert.rejects(channel.submit(first), { code: 'UNAVAILABLE' });
});

test('localhost remains local and the origin is canonical', async t => {
  const { node } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, JSON.parse(JSON.stringify(info).replaceAll('127.0.0.1', 'localhost')));
    json(res, empty);
  });
  const channel = await connect(node.replace('127.0.0.1', 'LOCALHOST') + '/');
  assert.equal(channel.node, node.replace('127.0.0.1', 'localhost'));
  assert.deepEqual(await channel.search(query), empty);
});

test('maximum signed records fit the byte budget in both HTTP and MCP', async t => {
  const { owner, privateKey } = createOwner();
  const records = Array.from({ length: 50 }, (_, i) => signPost({
    action: 'publish', owner, id: String(i).padStart(80, 'x'), version: 1,
    text: '京都' + '\0'.repeat(4090), audience: 'public', contact: false, expiresAt: null,
    keywords: Array.from({ length: 16 }, (_, j) => String(j).padStart(96, '\0')),
  }, privateKey));
  const directory = {
    read() { throw new Error('Unexpected read'); },
    submit() { throw new Error('Unexpected submission'); },
    search({ limit }) { return { records: records.slice(0, limit), cursor: null }; },
  };
  const node = await listen(t, createGateway({ directory }));
  for (const path of ['/', '/mcp']) {
    const channel = await connect(node + path);
    for (const limit of [1, 50]) {
      const page = await channel.search({ terms: ['京都'], limit });
      assert.deepEqual(page.records, records.slice(0, limit));
    }
  }
});
