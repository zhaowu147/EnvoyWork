import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { signCard, verifyCard } from '../../core/mesh.mjs';
import { newPeopleRequest, peopleSchema } from '../../core/people.mjs';
import { createGateway } from '../index.mjs';
import { local, unused } from './local.mjs';

// These configured origins are metadata. local() sends only to its ephemeral listener.
const origin = 'http://localhost:7311';
const peer = 'http://localhost:7312';
const neighbor = 'http://localhost:7313';
const epoch = 'A'.repeat(22);
const directoryEpoch = 'g'.repeat(22);
const lookup = { terms: ['民宿'] };
const path = '/v6/search';

function mesh(search) {
  const { owner, privateKey } = createOwner();
  return {
    neighbors: [neighbor],
    index: {
      key: owner, peopleEpoch: epoch, search, changes() {},
      signCard: body => signCard(body, privateKey),
    },
  };
}

function publish(fields) {
  const { owner, privateKey } = createOwner();
  return signPost({
    action: 'publish', id: 'inn', version: 1, owner, audience: 'public',
    contact: false, text: '京都民宿', keywords: [], expiresAt: null, ...fields,
  }, privateKey);
}

async function both(client, query, expected, status = 200) {
  const reply = await client.post(path, query);
  assert.equal(reply.status, status);
  if (status === 429) assert.equal(reply.headers['retry-after'], '1');
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.ok(isDeepStrictEqual(reply.json(), expected));
  const rpc = await client.rpc('tools/call', { name: 'meshSearch', arguments: query });
  assert.equal(rpc.status, 200);
  const { result } = rpc.json();
  assert.equal(Boolean(result?.isError), status !== 200);
  assert.ok(isDeepStrictEqual(result?.structuredContent, expected));
  assert.ok(isDeepStrictEqual(JSON.parse(result.content[0].text), expected));
}

test('disabled mesh exposes no extra declaration, search route or tool', async t => {
  const client = await local(t);
  const info = (await client.send('/')).json();
  assert.ok(!('mesh' in info) && !('meshSearch' in info.endpoints));
  assert.equal((await client.post(path, lookup)).status, 404);
  assert.equal((await client.post('/v6/changes', {})).status, 404);
  const tools = (await client.rpc('tools/list')).json().result.tools;
  assert.ok(!tools.some(tool => tool.name === 'meshSearch'));
});

test('the gateway signs only the configured fixed origin, identity and introductions', () => {
  const config = { directory: unused, origin, mesh: mesh(() => {}) };
  const reject = options => assert.throws(() => createGateway(options), /INVALID_MESH/);
  reject({ ...config, origin: undefined });
  reject({ ...config, origin: origin + '/' });
  for (const neighbors of [
    [origin], [neighbor, neighbor], [peer + '/'], [peer + '/mcp'],
    Array.from({ length: 9 }, (_, i) => 'http://localhost:' + (7400 + i)),
  ]) reject({ ...config, mesh: { ...config.mesh, neighbors } });
  const { index } = config.mesh;
  const sign = index.signCard;
  index.signCard = body => sign({ ...body, neighbors: [] });
  reject(config);
});

test('all three entries bind the mesh card to the configured site and advertise both query shapes', async t => {
  for (const paired of [false, true]) {
    const config = { origin, mesh: mesh(() => {}), ...(paired ? { peer } : {}) };
    const client = await local(t, { changes() {} }, config);
    const home = (await client.send('/')).json();
    const manifest = (await client.send('/.well-known/envoywork.json')).json();
    const describe = (await client.rpc('tools/call', { name: 'describe', arguments: {} }))
      .json().result.structuredContent;
    for (const info of [home, manifest, describe]) {
      assert.equal(info.phase, paired ? 3 : 1);
      assert.equal(info.mesh?.version, 1);
      assert.ok(info.endpoints.meshSearch === origin + path);
      assert.ok(info.endpoints.meshChanges === origin + '/v6/changes');
      assert.deepEqual(info.capabilities, ['search', 'read', 'submit', 'describe', 'meshSearch']);
      const body = verifyCard(info.mesh.card, origin);
      assert.ok(body.key === config.mesh.index.key && body.epoch === epoch);
      assert.ok(body.peer === (paired ? peer : null) && body.mailKey === null);
      assert.ok(isDeepStrictEqual(body.neighbors, [neighbor]));
      assert.equal(body.until - body.at, 300000);
    }
    for (const guide of [(await client.send('/agent/v1/SKILL.md')).text, describe.guide]) {
      assert.ok(guide.includes('meshSearch') && guide.includes(origin + path) && guide.includes(epoch));
    }
    const init = (await client.rpc('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    })).json().result;
    for (const text of [init.instructions, describe.guide]) assert.ok(text.includes('envoywork.com/mesh'));
    for (const params of [{}, { _meta: { 'envoywork.com/mesh': '1' } }]) {
      const old = (await client.rpc('tools/list', params)).json().result.tools;
      assert.deepEqual(old.map(tool => tool.name), ['describe', 'search', 'read', 'submit']);
    }
    const opts = { _meta: { 'envoywork.com/mesh': 1 } };
    const tools = (await client.rpc('tools/list', opts)).json().result.tools;
    assert.equal(tools.length, 5);
    const schema = tools.find(tool => tool.name === 'meshSearch').inputSchema;
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.oneOf[0].required, ['terms']);
    assert.deepEqual(schema.oneOf[1], peopleSchema);
  }
});

test('mesh lookup supports mixed pairs and independent people epoch, and rejects invalid whole pages', async t => {
  const a = publish({ pair: pairId(origin, peer) });
  const b = publish({ pair: pairId(peer, neighbor) });
  let page = { records: [a, b], cursor: null };
  let calls = 0;
  const client = await local(t, { peopleEpoch: directoryEpoch }, {
    origin, mesh: mesh(() => { calls++; return page; }),
  });
  const people = { mode: 'people', must: [['民宿']], requestId: newPeopleRequest(epoch) };
  await both(client, { ...people, requestId: newPeopleRequest(directoryEpoch) }, { error: 'INVALID_INPUT' }, 400);
  assert.equal(calls, 0);
  await both(client, lookup, { ...page, scope: 'local' });
  page = { ...page, mode: people.mode, requestId: people.requestId };
  await both(client, people, { ...page, scope: 'local' });
  assert.equal(calls, 4);
  const valid = page;
  const failure = { error: 'UNAVAILABLE' };
  await both(client, { ...people, limit: 1 }, failure, 503);
  for (const bad of [
    publish({}), publish({ pair: b.body.pair, expiresAt: 1 }),
    publish({ pair: b.body.pair, text: '无关' }), a,
    { ...b, signature: a.signature },
  ]) {
    page = { ...valid, records: [a, bad] };
    await both(client, people, failure, 503);
  }
  page = { records: [a, publish({})], cursor: null };
  await both(client, lookup, failure, 503);
});

test('the people example binds a query to the advertised signed index, even if a backend changes', async t => {
  let calls = 0;
  const config = mesh(({ mode, requestId }) => {
    calls++;
    return { mode, requestId, records: [], cursor: null };
  });
  const client = await local(t, { peopleEpoch: directoryEpoch }, { origin, mesh: config });
  const info = (await client.call('describe')).structuredContent;
  const input = JSON.parse(info.guide.match(/\{"mode":"people",[^{}]+\}/u)[0]);
  const signed = verifyCard(info.mesh.card, origin);
  input.requestId = newPeopleRequest(signed.epoch);
  await both(client, input, { mode: 'people', requestId: input.requestId, scope: 'local', records: [], cursor: null });
  await both(client, { ...input, terms: ['inn'] }, { error: 'INVALID_INPUT' }, 400);
  const wrong = { ...input, requestId: newPeopleRequest(info.people.epoch) };
  await both(client, wrong, { error: 'INVALID_INPUT' }, 400);
  config.index.peopleEpoch = directoryEpoch;
  await both(client, wrong, { error: 'UNAVAILABLE' }, 503);
  await both(client, input, { error: 'UNAVAILABLE' }, 503);
  assert.equal(calls, 2, 'fail before issuing a mismatched query');
});

test('HTTP and MCP share the mesh search budget while directory and withdrawal reads remain available', async t => {
  // Only the refill clock is fixed. All requests still traverse the real server.
  t.mock.method(performance, 'now', () => 1);
  const empty = () => ({ records: [], cursor: null });
  const config = mesh(empty);
  config.index.changes = ({ lane, after }) => ({ lane, next: after, more: false, items: [], epoch });
  const client = await local(t, { search: empty }, { origin, mesh: config });
  for (let i = 0; i < 120; i++) assert.equal((await client.post(path, lookup)).status, 200);
  await both(client, lookup, { error: 'CAPACITY' }, 429);
  assert.equal((await client.post('/v1/search', lookup)).status, 200);
  assert.equal((await client.post('/v6/changes', { lane: 'withdraw', after: 0, limit: 1 })).status, 200);
});
