import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { verifyCard } from '../../../core/mesh.mjs';
import { newPeopleRequest } from '../../../core/people.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { openMeshIndex } from '../../../directory/mesh.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { connect, connectMeshNode, connectPairNode } from '../index.mjs';
import { fixture, listen } from './local.mjs';

const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];
const query = { terms: [' 京都 ', 'INN'] };

async function setup(t, paired, batchRead = false) {
  const neighbor = await fixture(t, (_path, res) => res.destroy());
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  const origin = 'http://127.0.0.1:' + port;
  const peer = paired ? neighbor.node : undefined;
  const pair = paired ? pairId(origin, peer) : undefined;
  const directory = openDirectory({ path: ':memory:', pair });
  const index = openMeshIndex({ path: ':memory:' });
  const mailbox = paired ? openMailbox({ path: ':memory:' }) : undefined;
  const mesh = { index, neighbors: [neighbor.node] };
  const server = createGateway({ origin, directory, peer, mailbox, mesh, batchRead });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    mailbox?.close();
    index.close();
    directory.close();
  });
  await new Promise(resolve => reserve.close(resolve));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { node: origin, index, directory, mailbox, pair, neighbor, server };
}

function author() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'stay' };
  function publish(pair) {
    return signPost({
      ...key, action: 'publish', version: 1, text: '京都', keywords: ['inn'],
      audience: 'public', contact: false, expiresAt: null, ...(pair ? { pair } : {}),
    }, privateKey);
  }
  return { key, publish };
}

for (const paired of [false, true]) {
  test((paired ? 'pair with mail' : 'standalone index') + ' keeps original and mesh routes distinct at all entries', async t => {
    const { node, index, directory, mailbox, pair, neighbor } = await setup(t, paired);
    const a = author();
    const other = pairId(neighbor.node, 'http://localhost:4');
    const outside = a.publish(other);
    const inside = a.publish(pair);
    index.merge({ record: outside });
    directory.submit(inside);
    for (const path of entries) {
      const old = await (paired ? connectPairNode : connect)(node + path);
      assert.ok(!('meshSearch' in old) && !('card' in old) && !('meshEpoch' in old));
      assert.ok(!('readBatch' in old));
      assert.ok(isDeepStrictEqual((await old.search(query)).records, [inside]));
      const channel = await connectMeshNode(node + path);
      assert.ok(!('readBatch' in channel));
      assert.ok(Object.isFrozen(channel) && Object.isFrozen(channel.card)
        && Object.isFrozen(channel.card.body) && Object.isFrozen(channel.card.body.neighbors));
      const card = verifyCard(channel.card, node);
      assert.ok(card.key === index.key && channel.meshEpoch === card.epoch);
      assert.ok(channel.peopleEpoch === directory.peopleEpoch && card.epoch !== channel.peopleEpoch);
      assert.ok(channel.pair === pair && channel.peer === (paired ? neighbor.node : undefined));
      assert.ok(channel.mailKey === mailbox?.key && Boolean(channel.mail) === paired);
      assert.ok(isDeepStrictEqual((await channel.search(query)).records, [inside]));
      assert.ok(isDeepStrictEqual((await channel.read(a.key)).record, inside));
      assert.ok(isDeepStrictEqual((await channel.meshSearch(query)).records, [outside]));
      await assert.rejects(channel.submit(outside), { code: 'INVALID_RECORD' });
      const input = { mode: 'people', must: [['inn']], requestId: newPeopleRequest(channel.meshEpoch) };
      await assert.rejects(channel.search(input), { code: 'INVALID_INPUT' });
      await assert.rejects(channel.meshSearch({ ...input, requestId: newPeopleRequest(channel.peopleEpoch) }),
        { code: 'INVALID_INPUT' });
      assert.ok(isDeepStrictEqual((await channel.meshSearch(input)).records, [outside]));
    }
    assert.equal(neighbor.calls.length, 0);
  });
}

test('G1 pair and mesh channels use one batch at each entry without contacting the peer', async t => {
  const { node, pair, directory, neighbor, server } = await setup(t, true, true);
  const paths = [];
  server.on('request', req => paths.push(req.url));
  const owners = Array.from({ length: 5 }, author);
  const keys = owners.map(a => a.key);
  const items = owners.map((a, i) => {
    if (i === 4) return { ...a.key, status: 'missing', record: null };
    const record = a.publish(pair);
    directory.submit(record);
    return { ...a.key, status: 'active', record };
  });
  for (const open of [connectPairNode, connectMeshNode]) {
    for (const entry of entries) {
      const channel = await open(node + entry);
      assert.equal(typeof channel.readBatch, 'function');
      assert.equal(typeof channel.meshSearch, open === connectMeshNode ? 'function' : 'undefined');
      const start = paths.length;
      const value = await channel.readBatch({ keys });
      assert.ok(isDeepStrictEqual(value, { scope: 'local', items }));
      assert.deepEqual(paths.slice(start), [entry === '/mcp' ? entry : '/v1/read']);
      assert.equal((await channel.read(keys[0])).status, 'active');
    }
  }
  assert.equal(neighbor.calls.length, 0);
});

test('HTTP and MCP fit a full batch of five heavily escaped signed records', async t => {
  const { node, pair, directory } = await setup(t, true, true);
  const { owner, privateKey } = createOwner();
  const keys = Array.from({ length: 5 }, (_, i) => ({ owner, id: String(i).padStart(80, 'x') }));
  const items = keys.map(key => {
    const record = signPost({
      ...key, action: 'publish', version: 1, pair, audience: 'public', contact: false, expiresAt: null,
      text: '京都' + '\0'.repeat(4090),
      keywords: Array.from({ length: 16 }, (_, j) => String(j).padStart(96, '\0')),
    }, privateKey);
    directory.submit(record);
    return { ...key, status: 'active', record };
  });
  for (const path of ['/', '/mcp']) {
    const channel = await connectPairNode(node + path);
    assert.ok(isDeepStrictEqual(await channel.readBatch({ keys }), { scope: 'local', items }));
  }
});

test('owner expansion orders matching ids by group and replays a page across HTTP and MCP', async t => {
  const { node, index } = await setup(t, false);
  const a = author();
  const pairs = [2, 3].map(n => pairId(node, 'http://localhost:' + n)).sort();
  const records = pairs.map(a.publish);
  for (const record of [...records].reverse()) index.merge({ record });
  const http = await connectMeshNode(node);
  const mcp = await connectMeshNode(node + '/mcp');
  const find = options => ({
    mode: 'people', must: [['京都']], requestId: newPeopleRequest(http.meshEpoch), ...options,
  });
  assert.equal((await http.meshSearch(find())).records.length, 1);
  assert.ok(isDeepStrictEqual((await mcp.meshSearch(find({ owner: a.key.owner }))).records, records));
  const args = find({ owner: a.key.owner, limit: 1 });
  const first = await http.meshSearch(args);
  assert.ok(first.cursor && isDeepStrictEqual(first.records, [records[0]]));
  assert.ok(isDeepStrictEqual(await mcp.meshSearch(args), first));
  const second = await mcp.meshSearch({ ...args, cursor: first.cursor });
  assert.ok(second.cursor === null && isDeepStrictEqual(second.records, [records[1]]));
});

test('a directory without mesh supports old calls but never receives a fallback mesh query', async t => {
  let calls = 0;
  const node = await listen(t, createGateway({
    directory: { read() {}, submit() {}, search() { calls++; return { records: [], cursor: null }; } },
  }));
  for (const path of entries) {
    await assert.rejects(connectMeshNode(node + path), { code: 'UNSUPPORTED' });
    assert.equal(calls, 0);
  }
  assert.equal((await (await connect(node + '/mcp')).search(query)).records.length, 0);
  assert.equal(calls, 1);
});
