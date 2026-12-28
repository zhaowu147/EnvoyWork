import assert from 'node:assert/strict';
import test from 'node:test';
import { pairId } from '../../../core/index.mjs';
import { connect, connectPairNode } from '../index.mjs';
import { fixture, guide, json, sample } from './local.mjs';

const empty = { records: [], cursor: null, scope: 'local' };
const query = { terms: ['京都'] };

async function peer(t, options = {}) {
  const { version = '2025-11-25' } = options;
  return fixture(t, (_path, res, info, message) => {
    const reply = result => json(res, { jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') {
      return reply({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    }
    if (message.method === 'notifications/initialized') {
      if (options.badNotification) return json(res, empty);
      res.writeHead(202);
      return res.end();
    }
    if (message.method === 'tools/list') {
      const names = options.tools ?? info.capabilities;
      return reply(options.list ?? { tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) });
    }
    const description = { ...info, guide: guide(info), ...options.override };
    const value = message.params.name === 'describe' ? description : empty;
    const result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false };
    if (version !== '2025-03-26') result.structuredContent = value;
    if (options.change && message.params.name !== 'describe') {
      return options.change(res, message, result);
    }
    return reply(result);
  });
}

test('MCP ignores bounded unique extensions and rejects duplicates, missing tools and remote signing', async t => {
  const options = {};
  const { node, calls, info } = await peer(t, options);
  const base = info.capabilities;
  const extra = Array.from({ length: 28 }, (_, i) => 'future.lookup-' + i);
  options.tools = [...extra, ...base];
  const channel = await connect(node + '/mcp');
  assert.deepEqual(Object.keys(channel).sort(), ['node', 'read', 'search', 'submit']);
  assert.deepEqual(await channel.search(query), empty);
  assert.deepEqual(calls[2].data.params, {});
  assert.deepEqual(calls.slice(3).map(c => c.data.params.name), ['describe', 'search']);
  for (options.tools of [
    [...base, ...extra, 'overflow'], [...base, 'read'], [...base, 'extra', 'extra'],
    [...base, 'sign'], [...base, 'mail'], [...base.slice(1), 'future'], [...base, ''],
    [...base, 'future\n'], [...base, 'x'.repeat(129)], [...base, 1],
  ]) await assert.rejects(connect(node + '/mcp'), { code: 'UNSUPPORTED' });
  const tools = base.map(name => ({ name, inputSchema: { type: 'object' } }));
  for (options.list of [
    { tools, nextCursor: 'x' }, { tools: [...tools.slice(1), { name: base[0] }] },
    { tools: [...tools, { name: 'readBatch', inputSchema: { type: 'string' } }] },
  ]) await assert.rejects(connect(node + '/mcp'), { code: 'UNSUPPORTED' });
  assert.ok(calls.every(c => !c.data.params?.name || ['describe', 'search'].includes(c.data.params.name)));
});

test('MCP batch needs the requested tool and an exact pair offer, with no HTTP or tool fallback', async t => {
  const options = {};
  const { node, calls, info } = await peer(t, options);
  const remote = 'http://127.0.0.1:1';
  const pair = pairId(node, remote);
  const batchRead = { version: 1, max: 5 };
  options.override = {
    peer: remote, pair, scope: 'pair', phase: 3, batchRead,
    guide: ['envoywork.discovery.116.pair', remote, pair, ...Object.values(info.endpoints)].join('\n'),
  };
  const open = () => connectPairNode(node + '/mcp');
  assert.ok(!('readBatch' in await open()));
  options.tools = [...info.capabilities, 'readBatch', 'future'];
  for (options.override.batchRead of [undefined, { version: 2, max: 5 }]) {
    assert.ok(!('readBatch' in await open()));
  }
  options.override.batchRead = batchRead;
  const channel = await open();
  const key = sample().key;
  const value = { scope: 'local', items: [{ ...key, status: 'missing', record: null }] };
  let contradict = false;
  options.change = (res, { id }) => json(res, {
    jsonrpc: '2.0', id, result: {
      content: [{ type: 'text', text: JSON.stringify(value) }], isError: false,
      structuredContent: contradict ? { ...value, items: [] } : value,
    },
  });
  assert.equal((await channel.readBatch({ keys: [key] })).items[0].status, 'missing');
  contradict = true;
  await assert.rejects(channel.readBatch({ keys: [key] }), { code: 'UNAVAILABLE' });
  assert.ok(calls.every(c => c.path === '/mcp'));
  for (const { data } of calls.filter(c => c.data.method === 'tools/list')) {
    assert.deepEqual(data.params, { _meta: { 'envoywork.com/batchRead': 1 } });
  }
  assert.deepEqual(calls.filter(c => c.data.params?.name).map(c => c.data.params.name),
    ['describe', 'describe', 'describe', 'describe', 'readBatch', 'readBatch']);
});

test('MCP honors the negotiated version, uses distinct ids and never calls HTTP actions', async t => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    const { node, calls } = await peer(t, { version });
    const channel = await connect(node + '/mcp');
    assert.deepEqual(await channel.search(query), empty);
    assert.deepEqual(calls.map(c => c.data.method), [
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call',
    ]);
    assert.deepEqual(calls.map(c => c.data.id), [1, undefined, 2, 3, 4]);
    assert.equal(calls[0].headers['mcp-protocol-version'], undefined);
    assert.equal(calls[0].data.params.protocolVersion, '2025-11-25');
    for (const call of calls.slice(1)) {
      assert.equal(call.headers['mcp-protocol-version'], version);
      assert.equal(call.headers.accept, 'application/json, text/event-stream');
      assert.equal(call.path, '/mcp');
      assert.equal(call.headers.cookie, undefined);
    }
    assert.deepEqual(calls[3].data.params, { name: 'describe', arguments: {} });
    assert.deepEqual(calls[4].data.params, { name: 'search', arguments: query });
  }
});

test('MCP handshake failures never fall back to another endpoint', async t => {
  for (const options of [
    { version: '2099-01-01' }, { badNotification: true }, { tools: ['search', 'read', 'describe'] },
    { override: { mcpVersions: [] } }, { override: { guide: '' } }, { override: { scope: 'global' } },
  ]) {
    const { node, calls } = await peer(t, options);
    await assert.rejects(connect(node + '/mcp'), /UNAVAILABLE|UNSUPPORTED/);
    assert.ok(calls.every(c => c.path === '/mcp'));
    assert.ok(calls.every(c => c.data.params?.name !== 'submit'));
  }
});

test('MCP message integrity, error redaction and no replay on lost tool responses', async t => {
  const options = {};
  const { node, calls } = await peer(t, options);
  const channel = await connect(node + '/mcp');
  const record = sample().publish(1);
  const respond = (res, { id }, result) => json(res, { jsonrpc: '2.0', id, result });
  for (const change of [
    (res, message, result) => respond(res, { id: message.id + 1 }, result),
    (res, message, result) => respond(res, message, { ...result, structuredContent: { ...empty, cursor: 'fork' } }),
    (res, message, result) => respond(res, message, { ...result, isError: true }),
    (res, message, result) => respond(res, message, {
      ...result, content: [{ type: 'text', text: '{"sensitive text' }],
    }),
    (res, { id }) => json(res, { jsonrpc: '2.0', id, error: { code: -32603, message: 'sensitive text' } }),
  ]) {
    options.change = change;
    await assert.rejects(channel.search(query), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  }
  options.change = (res, message) => {
    const data = { error: 'CONFLICT' };
    respond(res, message, {
      isError: true, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    });
  };
  await assert.rejects(channel.submit(record), { code: 'CONFLICT' });
  options.change = res => res.destroy();
  await assert.rejects(channel.submit(record), { code: 'UNAVAILABLE' });
  assert.equal(calls.filter(c => c.data.params?.name === 'submit').length, 2);
});
