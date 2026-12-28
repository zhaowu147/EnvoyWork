import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { createGateway } from '../index.mjs';
import { local, unused } from './local.mjs';

// Configured origins are metadata only. local() uses an ephemeral loopback port.
const origin = 'http://localhost:7411';
const peer = 'http://localhost:7412';
const pair = pairId(origin, peer);
const enabled = { origin, peer, batchRead: true };
const path = '/v1/read';
const batchMeta = { 'envoywork.com/batchRead': 1 };
const meshMeta = { 'envoywork.com/mesh': 1 };
const methods = { changes() {} };

function fixture() {
  const { owner, privateKey } = createOwner();
  const keys = ['z', 'q', 'b', 'a', 'm'].map(id => ({ owner, id }));
  const publish = (fields = {}) => signPost({
    ...keys[0], action: 'publish', version: 1, pair, audience: 'public',
    contact: false, text: '合成测试', keywords: [], expiresAt: null, ...fields,
  }, privateKey);
  const withdrawn = signPost({ ...keys[1], action: 'withdraw', version: 2, pair }, privateKey);
  const records = [publish(), withdrawn];
  const items = ['active', 'withdrawn', 'expired', 'missing', 'conflict'].map((status, i) => ({
    ...keys[i], status, record: records[i] ?? null,
  }));
  return { keys, items, publish };
}

async function tools(client, meta) {
  return (await client.rpc('tools/list', { _meta: meta })).json().result.tools;
}

async function both(client, input, expected, status = 200) {
  const response = await client.post(path, input);
  assert.equal(response.status, status);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(isDeepStrictEqual(response.json(), expected));
  const result = (await client.rpc('tools/call', {
    name: 'readBatch', arguments: input,
  })).json().result;
  assert.equal(Boolean(result?.isError), status !== 200);
  assert.ok(isDeepStrictEqual(result?.structuredContent, expected));
  assert.ok(isDeepStrictEqual(JSON.parse(result.content[0].text), expected));
}

test('batch read requires an explicit paired site and defaults to disabled', async t => {
  assert.throws(() => createGateway({ origin, directory: unused, batchRead: true }));
  const { keys } = fixture();
  for (const config of [{ origin }, { origin, peer }, { ...enabled, batchRead: false }]) {
    const client = await local(t, methods, config);
    assert.ok(!('batchRead' in (await client.send('/')).json()));
    assert.ok(!(await tools(client, batchMeta)).some(tool => tool.name === 'readBatch'));
    assert.equal((await client.post(path, { keys })).status, 400);
    const reply = await client.rpc('tools/call', { name: 'readBatch', arguments: { keys } });
    assert.equal(reply.json().error.code, -32602);
  }
});

test('all entries advertise the opt-in without changing old capabilities or endpoints', async t => {
  const old = await local(t, methods, { origin, peer });
  const baseline = (await old.send('/')).json();
  const client = await local(t, methods, enabled);
  const describe = (await client.rpc('tools/call', { name: 'describe', arguments: {} }))
    .json().result.structuredContent;
  for (const info of [(await client.send('/')).json(),
    (await client.send('/.well-known/envoywork.json')).json(), describe]) {
    assert.deepEqual(info.batchRead, { version: 1, max: 5 });
    assert.deepEqual(info.capabilities, baseline.capabilities);
    assert.ok(isDeepStrictEqual(info.endpoints, baseline.endpoints));
  }
  for (const guide of [(await client.send('/agent/v1/SKILL.md')).text, describe.guide]) {
    assert.ok(guide.includes('envoywork.com/batchRead') && guide.includes('readBatch'));
  }
});

test('tools/list negotiates mesh and batch independently and only at numeric version 1', async t => {
  const { owner, privateKey } = createOwner();
  const mesh = {
    neighbors: [],
    index: {
      key: owner, peopleEpoch: 'A'.repeat(22), changes() {}, search() {},
      signCard: body => signCard(body, privateKey),
    },
  };
  const client = await local(t, methods, { ...enabled, mesh });
  for (const [meta, extra] of [
    [{}, []], [{ 'envoywork.com/batchRead': '1' }, []],
    [meshMeta, ['meshSearch']], [batchMeta, ['readBatch']],
    [{ ...meshMeta, ...batchMeta }, ['meshSearch', 'readBatch']],
  ]) {
    const list = await tools(client, meta);
    assert.deepEqual(list.map(tool => tool.name).sort(),
      ['describe', 'read', 'search', 'submit', ...extra].sort());
    if (extra.includes('readBatch')) {
      const schema = list.find(tool => tool.name === 'readBatch').inputSchema;
      assert.deepEqual(schema.required, ['keys']);
      assert.equal(schema.additionalProperties, false);
      assert.equal(schema.properties.keys.minItems, 1);
      assert.equal(schema.properties.keys.maxItems, 5);
    }
  }
});

test('HTTP and MCP preserve every state in input order and keep MCP read single', async t => {
  const { keys, items } = fixture();
  const reads = [];
  const client = await local(t, {
    ...methods,
    read(key) {
      reads.push(key);
      const { status, record } = items.find(item => item.id === key.id);
      return { status, record };
    },
  }, enabled);
  const legacy = await client.rpc('tools/call', { name: 'read', arguments: { keys } });
  assert.ok(legacy.json().result?.isError);
  assert.equal(reads.length, 0);
  for (const count of [5, 1]) {
    const subset = keys.slice(0, count);
    await both(client, { keys: subset }, { scope: 'local', items: items.slice(0, count) });
    assert.ok(isDeepStrictEqual(reads.splice(0), [...subset, ...subset]));
  }
  const single = { scope: 'local', status: 'active', record: items[0].record };
  assert.ok(isDeepStrictEqual((await client.post(path, keys[0])).json(), single));
});

test('invalid or duplicate keys reject the entire request before any directory reads', async t => {
  const { keys } = fixture();
  let count = 0;
  const client = await local(t, {
    ...methods,
    read() { count++; return { status: 'missing', record: null }; },
  }, enabled);
  for (const input of [
    { keys: [] }, { keys: null }, { keys: [...keys, { ...keys[0], id: 'six' }] },
    { keys, terms: ['x'] }, { keys, ...keys[0] },
    { keys: [keys[0], { id: keys[0].id, owner: keys[0].owner }] },
    ...[null, { ...keys[1], owner: 'invalid' }, { ...keys[1], id: '/' },
      { ...keys[1], contact: false }].map(last => ({ keys: [keys[0], last] })),
  ]) await both(client, input, { error: 'INVALID_INPUT' }, 400);
  assert.equal(count, 0);
});

test('bad later records and private directory errors never expose partial results', async t => {
  const { keys, publish, items } = fixture();
  let bad;
  const client = await local(t, {
    ...methods,
    read(key) {
      if (key.id === keys[1].id) return { status: 'withdrawn', record: items[1].record };
      if (bad instanceof Error) throw bad;
      return bad;
    },
  }, enabled);
  const record = items[0].record;
  for (bad of [
    { status: 'active', record: { ...record, signature: items[1].record.signature } },
    { status: 'active', record: publish({ pair: pairId(origin, 'http://localhost:7413') }) },
    { status: 'active', record: publish({ expiresAt: 1 }) },
    { status: 'active', record: publish({ id: 'other' }) },
    { status: 'withdrawn', record }, { status: 'missing', record },
    new Error('private directory diagnostic'),
  ]) await both(client, { keys: [keys[1], keys[0]] }, { error: 'UNAVAILABLE' }, 503);
});

test('five-key debit is atomic and shares the 240-read budget with HTTP, MCP and search', async t => {
  // Keep refill at zero during this short burst, independent of machine speed.
  t.mock.method(performance, 'now', () => 1);
  const { keys } = fixture();
  let count = 0;
  const client = await local(t, {
    ...methods,
    read() { count++; return { status: 'missing', record: null }; },
    search() { return { records: [], cursor: null }; },
  }, enabled);
  for (let i = 0; i < 47; i++) assert.equal((await client.post(path, { keys })).status, 200);
  assert.equal((await client.post('/v1/search', { terms: ['test'] })).status, 200);
  assert.equal(count, 235);
  await both(client, { keys }, { error: 'CAPACITY' }, 429);
  assert.equal(count, 235);
  assert.equal((await client.call('readBatch', { keys: keys.slice(1) })).isError, false);
  assert.equal(count, 239);
  assert.equal((await client.post(path, keys[0])).status, 429);
  assert.equal(count, 239);
});

test('a positive single-read reserve requires paired batch reads and an integer from 1 to 24', () => {
  const directory = { ...unused, ...methods };
  const create = config => createGateway({ directory, ...config });
  for (const singleReadReserve of [null, true, false, '8', -1, 1.5, 25, Infinity, NaN]) {
    assert.throws(() => create({ ...enabled, singleReadReserve }), /INVALID_SINGLE_READ_RESERVE/);
  }
  for (const config of [{ origin }, { origin, peer }, { origin, batchRead: true }]) {
    assert.throws(() => create({ ...config, singleReadReserve: 1 }), /INVALID_SINGLE_READ_RESERVE/);
  }
  assert.doesNotThrow(() => create({ singleReadReserve: 0 }));
  for (const singleReadReserve of [1, 24]) {
    assert.doesNotThrow(() => create({ ...enabled, singleReadReserve }));
  }
});

test('without a reserve, a successful submission can still have its single read refused', async t => {
  t.mock.method(performance, 'now', () => 1);
  for (const config of [enabled, { ...enabled, singleReadReserve: 0 }]) {
    const directory = openDirectory({ path: ':memory:', pair });
    t.after(() => directory.close());
    const client = await local(t, directory, config);
    const { keys, publish } = fixture();
    for (let i = 0; i < 48; i++) assert.equal((await client.post(path, { keys })).status, 200);
    const record = publish();
    assert.equal((await client.post('/v1/submit', record)).json().status, 'stored');
    assert.equal((await client.post(path, keys[0])).status, 429);
    assert.ok(isDeepStrictEqual(directory.read(keys[0]).record, record));
  }
});

test('reserve keeps one shared balance for publication and withdrawal checks without extra tokens', async t => {
  let now = 1;
  t.mock.method(performance, 'now', () => now);
  const lines = [];
  t.mock.method(process.stderr, 'write', (line, done) => {
    lines.push(JSON.parse(line));
    done();
    return true;
  });
  const directory = openDirectory({ path: ':memory:', pair });
  t.after(() => directory.close());
  let reads = 0;
  const client = await local(t, {
    ...directory,
    read(key) { reads++; return directory.read(key); },
  }, { ...enabled, singleReadReserve: 8, metrics: true });
  const { keys, publish, items } = fixture();
  for (let i = 0; i < 46; i++) assert.equal((await client.post(path, { keys })).status, 200);
  const denied = { error: 'CAPACITY' };
  await both(client, { keys: keys.slice(0, 3) }, denied, 429);
  assert.equal(reads, 230);
  assert.equal((await client.call('readBatch', { keys: keys.slice(0, 2) })).isError, false);
  const one = { keys: keys.slice(0, 1) };
  await both(client, one, denied, 429);
  assert.equal(reads, 232);

  const key = keys[1];
  const record = publish(key);
  assert.equal((await client.post('/v1/submit', record)).json().status, 'stored');
  assert.ok(isDeepStrictEqual((await client.post(path, key)).json().record, record));
  const query = { terms: ['合成'] };
  assert.equal((await client.call('search', query)).isError, false);
  const withdrawal = items[1].record;
  assert.equal((await client.call('submit', withdrawal)).structuredContent.status, 'withdrawn');
  assert.ok(isDeepStrictEqual((await client.call('read', key)).structuredContent.record, withdrawal));
  for (let i = 0; i < 5; i++) assert.equal((await client.post(path, key)).status, 200);
  assert.equal((await client.post(path, key)).status, 429);
  assert.equal((await client.post('/v1/search', query)).status, 429);
  assert.equal(reads, 239);

  // At 240/s, 37 ms restores 8.88 tokens. Only after 38 ms can a batch spend one.
  now += 37;
  assert.equal((await client.post(path, one)).status, 429);
  now++;
  assert.equal((await client.call('readBatch', one)).isError, false);
  assert.equal(reads, 240);
  const closed = once(client.server, 'close');
  client.server.close();
  await closed;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].readKeys, 240);
  assert.equal(lines[0].operations.submit.requests, 2);
  assert.deepEqual(lines[0].capacityByReason, { read: 6, search: 1 });
});

test('five large records and their later withdrawal are verified against a real pair directory', async t => {
  const directory = openDirectory({ path: ':memory:', pair });
  t.after(() => directory.close());
  const client = await local(t, directory, enabled);
  const { owner, privateKey } = createOwner();
  const keys = Array.from({ length: 5 }, (_, i) => ({ owner, id: 'item-' + i }));
  const items = keys.map(key => {
    const record = signPost({
      ...key, action: 'publish', version: 1, pair, contact: false, audience: 'public',
      text: 'x' + '\0'.repeat(4095), keywords: ['test'], expiresAt: null,
    }, privateKey);
    directory.submit(record);
    return { ...key, status: 'active', record };
  });
  await both(client, { keys }, { scope: 'local', items });
  const record = signPost({ ...keys[1], pair, action: 'withdraw', version: 2 }, privateKey);
  assert.equal((await client.post('/v1/submit', record)).status, 200);
  items[1] = { ...keys[1], status: 'withdrawn', record };
  await both(client, { keys }, { scope: 'local', items });
});
