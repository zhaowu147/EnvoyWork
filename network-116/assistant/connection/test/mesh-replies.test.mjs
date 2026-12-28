import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { signCard } from '../../../core/mesh.mjs';
import { newPeopleRequest } from '../../../core/people.mjs';
import { connectMeshNode } from '../index.mjs';
import { fixture, json, sample } from './local.mjs';

const unavailable = { code: 'UNAVAILABLE' };
const query = { terms: ['京都'], limit: 1 };
const epoch = () => randomBytes(16).toString('base64url');

async function rotatingGuide(t) {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const state = {};
  const { node, calls, info } = await fixture(t, (path, res, info) => {
    if (path === '/agent/v1/SKILL.md') {
      const card = state.fetched ? state.second : state.first;
      state.fetched = true;
      const declaration = card ? '"mesh":' + JSON.stringify({ version: 1, card }) : '';
      res.writeHead(200, { 'Content-Type': 'text/markdown' });
      return res.end(['envoywork.discovery.116.post', ...Object.values(info.endpoints),
        declaration, state.current.body.epoch].join('\n'));
    }
    if (path === '/.well-known/envoywork.json') {
      now += 2; // The previous card expires between the two public responses.
      return json(res, { ...info, mesh: { version: 1, card: state.current } });
    }
    json(res, { scope: 'local', records: [], cursor: null });
  });
  info.capabilities.push('meshSearch');
  info.endpoints.meshSearch = node + '/v6/search';
  info.endpoints.meshChanges = node + '/v6/changes';
  const signer = createOwner();
  const body = {
    v: 1, node, key: signer.owner, peer: null, mailKey: null, epoch: epoch(), neighbors: [],
  };
  state.issue = (at, fields = {}, identity = signer) => signCard({
    ...body, at, until: at + 300000, ...fields, key: identity.owner,
  }, identity.privateKey);
  state.first = state.issue(start - 299999);
  state.current = state.issue(start + 1);
  state.second = state.current;
  return { state, calls, start, open: () => connectMeshNode(info.endpoints.skill) };
}

test('SKILL crossing a verified card renewal refetches only the guide, then sends one query', async t => {
  const { open, calls, state } = await rotatingGuide(t);
  const channel = await open();
  assert.ok(channel.card.signature === state.current.signature);
  await channel.meshSearch(query);
  assert.deepEqual(calls.map(c => c.path), [
    '/agent/v1/SKILL.md', '/.well-known/envoywork.json', '/agent/v1/SKILL.md', '/v6/search',
  ]);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('SKILL never renews without matching signed identities and a monotonic change', async t => {
  const { open, calls, state, start } = await rotatingGuide(t);
  const signed = state.first;
  const at = start - 1000;
  for (state.first of [
    null, { ...signed, signature: state.current.signature }, state.issue(at, {}, createOwner()),
    state.issue(at, { epoch: epoch() }), state.issue(at, { neighbors: ['http://127.0.0.1:1'] }),
    state.issue(start - 300001), state.issue(start + 2),
  ]) {
    state.fetched = false;
    const count = calls.length;
    await assert.rejects(open(), unavailable);
    assert.equal(calls.length, count + 2);
  }
  state.fetched = false;
  state.first = state.issue(at);
  state.current = { ...state.current, signature: signed.signature };
  const count = calls.length;
  await assert.rejects(open(), unavailable);
  assert.equal(calls.length, count + 2);
  assert.ok(calls.every(c => c.method === 'GET'));
});

test('a second mismatch stops the SKILL handshake without any business traffic', async t => {
  const { open, calls, state } = await rotatingGuide(t);
  state.second = state.first;
  await assert.rejects(open(), unavailable);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.method === 'GET'));
});

async function site(t) {
  const state = { signer: createOwner(), epoch: epoch(), fields: {}, records: [] };
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path !== '/') {
      return json(res, { scope: 'local', records: state.records, cursor: null, ...state.reply });
    }
    if (state.legacy) return json(res, info);
    const at = Date.now();
    const card = signCard({
      v: 1, node, key: state.signer.owner, at, until: at + (state.ttl ?? 300000),
      peer: null, mailKey: null, epoch: state.epoch, neighbors: [], ...state.fields,
    }, state.signer.privateKey);
    if (state.tamper) card.body.epoch = epoch();
    json(res, {
      ...info, expiresAt: at + 300000,
      capabilities: [...info.capabilities, 'meshSearch'],
      endpoints: {
        ...info.endpoints, meshSearch: node + '/v6/search',
        meshChanges: node + (state.badPath ? '/v3/changes' : '/v6/changes'),
      },
      mesh: { version: 1, card },
      ...state.optional,
    });
  });
  return { state, node, calls };
}

test('mesh display replies require opt-in, exact alignment, bounded entries and an unchanged declaration', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { node, state, calls } = await site(t);
  state.optional = { display: true };
  await assert.rejects(connectMeshNode(node), { code: 'UNSUPPORTED_VERSION' });
  state.optional = { display: 1 };
  state.ttl = 1000;
  const channel = await connectMeshNode(node);
  const pair = pairId(node, 'http://localhost:2');
  const { owner, privateKey } = createOwner();
  state.records = [signPost({
    action: 'publish', owner, id: 'sample', version: 1, text: '京都', keywords: [],
    audience: 'public', contact: false, expiresAt: null, pair,
  }, privateKey)];
  const opt = { ...query, display: 1 };
  for (const proofs of [undefined, [], {}, [null, false], [true], [''], [{ data: 'x'.repeat(6144) }]]) {
    state.reply = { proofs };
    await assert.rejects(channel.meshSearch(opt), unavailable);
  }
  for (const proof of [null, false]) {
    state.reply = { proofs: [proof] };
    assert.deepEqual((await channel.meshSearch(opt)).proofs, [proof]);
    assert.deepEqual(Object.keys(calls.at(-1).data).sort(), ['display', 'limit', 'terms']);
    await assert.rejects(channel.meshSearch(query), unavailable);
  }
  const before = calls.length;
  delete state.optional;
  t.mock.timers.tick(1000);
  await assert.rejects(channel.meshSearch(opt), { code: 'UNSUPPORTED' });
  assert.equal(calls.length - before, 1);
  assert.equal(calls.at(-1).method, 'GET');
});

test('mesh requires a matching live signed card and the declared v6 endpoints', async t => {
  const { node, state, calls } = await site(t);
  state.legacy = true;
  await assert.rejects(connectMeshNode(node), { code: 'UNSUPPORTED' });
  state.legacy = false;
  state.badPath = true;
  await assert.rejects(connectMeshNode(node), unavailable);
  state.badPath = false;
  state.tamper = true;
  await assert.rejects(connectMeshNode(node), unavailable);
  state.tamper = false;
  const now = Date.now();
  for (state.fields of [
    { node: 'http://127.0.0.1:1' }, { peer: 'http://127.0.0.1:1' },
    { mailKey: createOwner().owner }, { at: now - 10000, until: now - 1000 },
  ]) await assert.rejects(connectMeshNode(node), unavailable);
  assert.ok(calls.every(call => call.path === '/'));
});

test('same owner and id in multiple groups require owner expansion and ascending pair ties', async t => {
  const { node, state } = await site(t);
  const channel = await connectMeshNode(node);
  const { owner, privateKey } = createOwner();
  const [a, b] = [2, 3].map(n => pairId(node, 'http://localhost:' + n)).sort().map(pair =>
    signPost({
      action: 'publish', owner, id: 'stay', version: 1, text: '京都', keywords: [],
      audience: 'public', contact: false, expiresAt: null, pair,
    }, privateKey));
  state.reply = { mode: 'people', requestId: newPeopleRequest(state.epoch) };
  const input = { ...state.reply, must: [['京都']] };
  state.records = [a, b];
  await assert.rejects(channel.meshSearch(input), unavailable);
  assert.equal((await channel.meshSearch({ ...input, owner })).records.length, 2);
  for (state.records of [[b, a], [a, a]]) {
    await assert.rejects(channel.meshSearch({ ...input, owner }), unavailable);
  }
});

for (const field of ['signer', 'epoch']) {
  test('card expiry blocks pending search after a change of ' + field, async t => {
    const { node, state, calls } = await site(t);
    state.ttl = 300;
    const channel = await connectMeshNode(node);
    delete state.ttl;
    state[field] = field === 'signer' ? createOwner() : epoch();
    await delay(330);
    await assert.rejects(channel.meshSearch(query), unavailable);
    assert.deepEqual(calls.map(call => call.path), ['/', '/']);
  });
}

function post(text = '京都') {
  const { owner, privateKey } = createOwner();
  return signPost({
    action: 'publish', owner, id: 'test', version: 1, text, keywords: ['民宿'],
    audience: 'public', contact: false, expiresAt: null,
    pair: pairId('http://127.0.0.1:2', 'http://127.0.0.1:3'),
  }, privateKey);
}

test('mesh pages reject excess, unsigned changes, unpaired posts and irrelevant matches', async t => {
  const { node, state, calls } = await site(t);
  const channel = await connectMeshNode(node);
  await assert.rejects(channel.meshSearch({ terms: [] }), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 1);
  const good = post();
  state.records = [good];
  const page = await channel.meshSearch(query);
  assert.equal(page.records.length, 1);
  assert.equal(page.scope, 'local');
  for (state.records of [
    [good, post()], [{ ...good, signature: post().signature }],
    [sample().publish(1)], [post('大阪')],
  ]) await assert.rejects(channel.meshSearch(query), unavailable);
  assert.deepEqual(calls.slice(1).map(call => call.path), Array(5).fill('/v6/search'));
});
