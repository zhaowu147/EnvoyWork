import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { portableHead, signPortable } from '../../core/portable.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { openPortableIndex } from '../../directory/portable.mjs';
import { createGateway } from '../index.mjs';
import { jsonHeaders, local, received, unused } from './local.mjs';

// The configured origins are metadata. All HTTP calls use ephemeral loopback ports.
const origin = 'http://localhost:7311';
const peer = 'http://localhost:7312';
const neighbor = 'http://localhost:7313';
const pair = pairId(origin, peer);
const lookup = { terms: ['guesthouse'] };
const state = { lane: 'state', after: 0, limit: 32 };
const withdraw = { ...state, lane: 'withdraw' };
const feed = '/v11/changes';

function author(id = 'stay') {
  const { owner, privateKey } = createOwner();
  const key = { owner, id };
  const base = {
    ...key, action: 'publish', version: 1, text: 'Local guide', keywords: ['Guesthouse'],
    audience: 'public', contact: false, expiresAt: null,
  };
  return {
    key,
    publish: (version, fields) => signPortable({ ...base, portable: 1, version, ...fields }, privateKey),
    remove: version => signPortable({ ...key, action: 'withdraw', version, portable: 1 }, privateKey),
    legacy: fields => signPost({ ...base, ...fields }, privateKey),
  };
}

function store(t, open = openPortableIndex, options = {}) {
  const index = open({ path: ':memory:', ...options });
  t.after(() => index.close());
  return index;
}

async function setup(t, overrides = {}) {
  const index = store(t);
  const portable = { index: { ...index, ...overrides }, neighbors: [neighbor] };
  return { ...await local(t, {}, { origin, portable }), index };
}

async function result(response, status = 200) {
  const reply = await response;
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.status, status);
  return reply.json();
}

test('portable routes require a separate index, an explicit origin and a verified card', async t => {
  const old = await local(t);
  for (const path of ['/v11/info', '/v11/read', '/v11/search', '/v11/submit', feed]) {
    assert.deepEqual(await result(old.send(path), 404), { error: 'UNSUPPORTED' });
  }
  assert.doesNotMatch((await old.send('/agent/v1/SKILL.md')).text, /v11\//);
  const index = store(t);
  const portable = { index, neighbors: [] };
  function reject(options) {
    assert.throws(() => createGateway({ directory: unused, origin, portable, ...options }), /INVALID_PORTABLE/);
  }
  reject({ origin: undefined });
  reject({ origin: origin + '/' });
  reject({ directory: index });
  reject({ mesh: portable });
  reject({ portable: { index: { ...index, read: null }, neighbors: [] } });
  reject({ portable: { index: { ...index, signCard: body => index.signCard({ ...body, peer }) }, neighbors: [] } });
  for (const neighbors of [[origin], [peer, peer], [neighbor + '/'], Array(9).fill(peer)]) {
    reject({ portable: { index, neighbors } });
  }
});

test('v11 has an independent card and English HTTP guide without changing legacy discovery or tools', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const index = store(t);
  const mesh = { index: store(t, openMeshIndex), neighbors: [peer] };
  const directory = store(t, openDirectory, { pair });
  const config = { origin, peer, mesh, mailbox: { key: createOwner().owner, handle: assert.fail } };
  const old = await local(t, directory, config);
  const client = await local(t, directory, { ...config, portable: { index, neighbors: [neighbor] } });
  for (const path of ['/', '/.well-known/envoywork.json']) {
    assert.ok(same(await result(client.send(path)), await result(old.send(path))));
  }
  assert.ok(same((await client.rpc('tools/list')).json(), (await old.rpc('tools/list')).json()));
  const unsupported = await client.rpc('tools/call', { name: 'portableSearch', arguments: lookup });
  assert.equal(unsupported.json().error.code, -32602);
  const info = await result(client.send('/v11/info'));
  const { card } = info.portable;
  assert.ok(same(info, { network: 'EnvoyWork', version: '116', node: origin, portable: { version: 1, card } }));
  const body = verifyCard(card, origin);
  assert.ok(body.key === index.key && body.key !== mesh.index.key && body.epoch === index.peopleEpoch);
  assert.ok(body.peer === null && body.mailKey === null && same(body.neighbors, [neighbor]));
  for (const full of [false, true]) {
    const headers = full ? { Accept: 'text/markdown; detail=full' } : {};
    const { text } = await client.send('/agent/v1/SKILL.md', { headers });
    const describe = (await client.call('describe', full ? { detail: 'full' } : {})).structuredContent;
    assert.ok(text === describe.guide && !/\p{Script=Han}/u.test(text));
    for (const action of ['info', 'submit', 'search', 'read', 'changes']) {
      assert.ok(text.includes(origin + '/v11/' + action));
    }
    const section = text.slice(text.indexOf('## Portable public posts'), text.indexOf('## Access'));
    assert.match(section, /Verify signatures, term matches and expiry/);
    assert.match(section, /known edits, conflicts, expiry evidence or withdrawals/);
    assert.match(section, /local observation that may lag, without a read per hit/);
    assert.match(section, /To check one post/);
    assert.match(section, /failed or missing read never proves withdrawal/);
    assert.match(section, /network-wide display with contact disabled/);
    assert.match(section, /publication, edit or withdrawal, read back the same signed record before reporting success/);
    assert.equal(text.includes('envoywork.discovery.116.portable'), full);
    assert.equal(text.split('\n').filter(line => line.includes('"mesh":{')).length, 1);
  }
  now = body.until;
  const renewed = (await result(client.send('/v11/info'))).portable.card;
  assert.ok(verifyCard(renewed, origin).at === now && renewed.signature !== card.signature);
});

test('portable writes need no predecessor, deduplicate, resolve forks and respect withdrawal priority', async t => {
  const { post } = await setup(t);
  const a = author();
  const b = author();
  const submit = (record, status) => result(post('/v11/submit', record), status);
  const read = () => result(post('/v11/read', a.key));
  const search = extra => result(post('/v11/search', { ...lookup, ...extra }));
  const v4 = a.publish(4);
  assert.deepEqual(await read(), { status: 'missing', record: null });
  for (let i = 0; i < 2; i++) {
    assert.ok(same(await submit(v4), { ...a.key, status: 'stored', version: 4 }));
  }
  assert.ok(same(await read(), { status: 'active', record: v4 }));
  assert.ok(same(await search(), { scope: 'local', records: [v4], cursor: null }));
  assert.deepEqual(await submit(a.publish(3), 409), { error: 'CONFLICT' });
  assert.deepEqual(await submit(a.publish(4, { text: 'Fork' }), 409), { error: 'CONFLICT' });
  assert.deepEqual(await read(), { status: 'conflict', record: null });
  assert.deepEqual((await search()).records, []);
  const evidence = await result(post(feed, state));
  assert.equal(evidence.items[0].conflict.length, 2);
  const other = b.publish(1);
  await submit(a.publish(5));
  await submit(other);
  const first = await search({ limit: 1 });
  assert.ok(first.cursor && first.records.length === 1);
  const next = await search({ limit: 1, cursor: first.cursor });
  assert.ok(next.cursor === null && next.records.length === 1);
  assert.ok(first.records[0].body.owner !== next.records[0].body.owner);
  const removed = a.remove(2);
  assert.ok(same(await submit(removed), { ...a.key, status: 'withdrawn', version: 2 }));
  assert.ok(same(await read(), { status: 'withdrawn', record: removed }));
  assert.deepEqual(await submit(a.publish(9), 409), { error: 'CONFLICT' });
  assert.ok(same((await search()).records, [other]));
  const c = author();
  await submit(c.remove(1));
  assert.deepEqual(await submit(c.publish(2), 409), { error: 'CONFLICT' });
});

test('a verified search page requires one lookup and no extra reads per hit', async t => {
  const records = [author().publish(1), author().publish(3)];
  let searches = 0;
  let reads = 0;
  const { post } = await setup(t, {
    search() {
      searches++;
      return { records, cursor: null };
    },
    read() {
      reads++;
      throw new Error('unavailable');
    },
  });
  const page = await result(post('/v11/search', lookup));
  assert.ok(same(page, { scope: 'local', records, cursor: null }));
  assert.equal(searches, 1);
  assert.equal(reads, 0);
});

test('two legacy feeds and their signed posts stay separate from v11 in both directions', async t => {
  const index = store(t);
  const mesh = store(t, openMeshIndex);
  const directory = store(t, openDirectory, { pair });
  const { post } = await local(t, directory, {
    origin, peer, mesh: { index: mesh, neighbors: [] }, portable: { index, neighbors: [] },
  });
  const a = author();
  const legacy = a.legacy({ pair });
  const portable = a.publish(1);
  await result(post('/v1/submit', legacy));
  mesh.merge({ record: legacy });
  await result(post('/v11/submit', portable));
  for (const bad of [legacy, a.legacy(), { ...portable, signature: legacy.signature },
    { ...portable, body: { ...portable.body, contact: {} } }, { ...portable, privateKey: 'synthetic' }]) {
    assert.deepEqual(await result(post('/v11/submit', bad), 400), { error: 'INVALID_RECORD' });
  }
  assert.deepEqual(await result(post('/v1/submit', portable), 400), { error: 'INVALID_RECORD' });
  for (const version of [3, 6, 11]) {
    const page = await result(post('/v' + version + '/changes', state));
    assert.ok(same(page.items, [{ record: version === 11 ? portable : legacy }]));
  }
  for (const version of [1, 6, 11]) {
    const page = await result(post('/v' + version + '/search', lookup));
    assert.ok(same(page.records, [version === 11 ? portable : legacy]));
  }
});

test('only exact public requests reach the index and local errors remain opaque', async t => {
  let calls = 0;
  const reject = () => {
    calls++;
    throw Object.assign(new Error('private diagnostic'), { code: 'CAPACITY' });
  };
  const { post, send } = await setup(t, { read: reject, submit: reject, search: reject, changes: reject });
  const a = author();
  const record = a.publish(1);
  assert.equal((await post('/v11/info', {})).status, 405);
  assert.equal((await send('/v11/search')).status, 405);
  assert.equal((await send('/v11/info?query=1')).status, 404);
  assert.equal((await send('/v11/info', { headers: { Origin: peer } })).status, 403);
  assert.equal((await post('/v11/submit', record, { Cookie: 'synthetic' })).status, 403);
  for (const input of [{ mode: 'people' }, { ...lookup, display: 1 }, { ...lookup, limit: 51 },
    { terms: [' '] }, { terms: ['x'.repeat(97)] }, { terms: Array(9).fill('x') }]) {
    assert.deepEqual(await result(post('/v11/search', input), 400), { error: 'INVALID_INPUT' });
  }
  for (const body of ['{"terms":["a"],"terms":["b"]}', '{"terms":[']) {
    assert.equal((await send('/v11/search', { method: 'POST', headers: jsonHeaders, body })).status, 400);
  }
  assert.equal((await post('/v11/submit', { draft: 'x'.repeat(65536) })).status, 413);
  assert.equal((await post('/v11/read', { keys: [a.key] })).status, 400);
  assert.equal((await post('/v11/read', { ...a.key, pair })).status, 400);
  assert.equal((await post('/v11/submit', { ...record, signature: a.remove(1).signature })).status, 400);
  assert.equal((await post(feed, { ...state, ...lookup })).status, 400);
  assert.equal(calls, 0);
  for (const [name, input] of [['search', lookup], ['read', a.key], ['submit', record], ['changes', state]]) {
    const reply = await post('/v11/' + name, input);
    assert.deepEqual(await result(reply, 429), { error: 'CAPACITY' });
    assert.equal(reply.headers['retry-after'], '1');
  }
  assert.equal(calls, 4);
});

test('wrong domains, damaged signatures, private fields and mismatched replies fail closed', async t => {
  const a = author();
  const valid = a.publish(1);
  let record;
  const { post } = await setup(t, {
    read: () => ({ status: 'active', record }),
    search: () => ({ records: [valid, record], cursor: null }),
    changes: () => ({ epoch: 'portable-test-epoch', lane: 'state', next: 1, more: false, items: [{ record }] }),
    submit: () => ({ ...a.key, status: 'stored', version: 9 }),
  });
  async function unavailable(path, input) {
    assert.deepEqual(await result(post(path, input), 503), { error: 'UNAVAILABLE' });
  }
  for (record of [a.legacy({ pair }), a.legacy(), a.remove(2), a.publish(2, { expiresAt: 1 }),
    { ...valid, signature: a.remove(2).signature }, { ...valid, private: 'hidden' },
    { ...valid, body: { ...valid.body, contact: { box: 'hidden' } } }]) {
    await unavailable('/v11/read', a.key);
    await unavailable('/v11/search', lookup);
    await unavailable(feed, state);
  }
  record = author().publish(2, { keywords: [] });
  await unavailable('/v11/read', a.key);
  await unavailable('/v11/search', lookup);
  record = a.publish(2);
  await unavailable('/v11/search', lookup);
  await unavailable('/v11/submit', valid);
});

test('a deadline reached during a response cannot expose text or advance a feed page', async t => {
  const until = Date.now() + 500;
  let remaining = 0;
  t.mock.method(Date, 'now', () => remaining-- > 0 ? until - 1 : until);
  const a = author();
  const record = a.publish(1, { expiresAt: until });
  const { post } = await setup(t, {
    read() {
      remaining = 1; // Valid at signature check, expired by the final send.
      return { status: 'active', record };
    },
    search() {
      remaining = 0;
      return { records: [record], cursor: null };
    },
    changes() {
      remaining = 1;
      return { epoch: 'portable-test-epoch', lane: 'state', next: 1, more: false, items: [{ record }] };
    },
  });
  for (const [path, input] of [['/v11/read', a.key], ['/v11/search', lookup], [feed, state]]) {
    assert.deepEqual(await result(post(path, input), 503), { error: 'UNAVAILABLE' });
  }
});

test('expiry keeps only the signed head and a clock rollback cannot restore the text', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { post } = await setup(t);
  const a = author();
  const record = a.publish(1, { expiresAt: now + 100 });
  await result(post('/v11/submit', record));
  now += 100;
  assert.deepEqual(await result(post('/v11/read', a.key)), { status: 'expired', record: null });
  const page = await result(post(feed, state));
  assert.ok(same(page.items, [{ expired: portableHead(record) }]));
  now -= 50;
  assert.deepEqual((await result(post('/v11/search', lookup))).records, []);
});

test('portable waits follow both lanes, reject extra fields and drain on shutdown', async t => {
  const { server, post } = await setup(t);
  const a = author();
  const first = await result(post(feed, withdraw));
  const input = { ...withdraw, wait: { epoch: first.epoch, state: 0 } };
  const prefer = { Prefer: 'wait=30' };
  assert.equal((await post(feed, { ...input, lane: 'state' }, prefer)).status, 400);
  assert.equal((await post(feed, { ...input, pair }, prefer)).status, 400);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const start = received(server);
  const pending = post(feed, input, prefer);
  assert.equal((await start).socket.timeout, 31500);
  const record = a.publish(1);
  await result(post('/v11/submit', record));
  t.mock.timers.tick(150);
  assert.deepEqual(await result(pending), first);
  const page = await result(post(feed, state));
  assert.ok(same(page.items, [{ record }]));
  input.wait.state = page.next;
  const next = received(server);
  const reply = post(feed, input, prefer);
  const res = await next;
  await result(post('/v11/submit', record));
  t.mock.timers.tick(6000);
  assert.equal(res.headersSent, false);
  const removed = a.remove(2);
  await result(post('/v11/submit', removed));
  t.mock.timers.tick(150);
  const batch = await result(reply);
  assert.ok(same(batch.items, [{ record: removed }]));
  input.after = batch.next;
  const last = received(server);
  const waiting = post(feed, input, prefer);
  assert.equal((await last).socket.timeout, 31500);
  const stopped = once(server, 'close');
  server.close();
  assert.deepEqual((await result(waiting)).items, []);
  await stopped;
});
