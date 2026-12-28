import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, POST_SCHEMA, signPost, verifyPost } from '../../core/index.mjs';
import { createActions } from '../actions.mjs';
import { jsonHeaders, local, mcpHeaders, unused } from './local.mjs';

const where = '/mcp';
const query = { terms: ['民宿'] };
const hello = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'local-test', version: '1' },
};
const ping = { jsonrpc: '2.0', method: 'ping', id: 'one' };
const empty = { records: [], cursor: null };

function signedExample() {
  const { owner, privateKey } = createOwner();
  const body = {
    owner, id: 'kyoto', action: 'publish', version: 1,
    text: '京都民宿', keywords: [], audience: 'public', expiresAt: null, contact: false,
  };
  return {
    publish: signPost(body, privateKey),
    withdraw: signPost({ owner, id: body.id, action: 'withdraw', version: 2 }, privateKey),
  };
}

test('MCP negotiates a supported version and lists exactly four tools without a session', async t => {
  const { post, rpc, send } = await local(t);
  const { Accept } = mcpHeaders;
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2099-01-01']) {
    const init = { ...ping, method: 'initialize', params: { ...hello, protocolVersion: version } };
    const start = await send(where, {
      method: 'POST', headers: { ...jsonHeaders, Accept }, body: JSON.stringify(init),
    });
    assert.equal(start.status, 200);
    assert.equal(start.headers['mcp-session-id'], undefined);
    const { id, result } = start.json();
    assert.equal(id, 'one');
    assert.match(result.instructions, /describe.*search and read.*owner-signed/);
    assert.match(result.instructions, /user decides what to publish, whom to contact, what to disclose and what to promise/);
    assert.match(result.instructions, /checks permission for each action without asking twice.*choose your words, send, reply and report/);
    assert.match(result.instructions, /describe\(\{"detail":"full"\}\)/);
    assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    assert.equal(result.protocolVersion, version.startsWith('2099') ? hello.protocolVersion : version);
    const headers = { 'MCP-Protocol-Version': result.protocolVersion };
    const notice = await post(where, { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
    assert.equal(notice.status, 202);
    assert.equal(notice.text, '');
    const list = (await rpc('tools/list', {}, headers)).json().result;
    assert.deepEqual(list.tools.map(tool => tool.name).sort(), ['describe', 'read', 'search', 'submit']);
    const summaries = Object.fromEntries(list.tools.map(tool => [tool.name, tool.description]));
    assert.match(summaries.describe, /guide/);
    assert.deepEqual(list.tools.find(tool => tool.name === 'describe').inputSchema, {
      type: 'object', properties: { detail: { type: 'string', const: 'full' } },
      additionalProperties: false,
    });
    assert.match(summaries.search, /anonymously.*minimal terms.*private context local.*cannot authorize contact/);
    assert.match(summaries.read, /read before any retry/);
    assert.match(summaries.submit, /confirmation.*drafts or private keys.*Read back/);
    assert.deepEqual(list.tools.find(tool => tool.name === 'submit').inputSchema, POST_SCHEMA);
    for (const tool of list.tools) {
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.annotations.readOnlyHint, tool.name !== 'submit');
    }
    assert.deepEqual((await post(where, ping, headers)).json(), { jsonrpc: '2.0', id: 'one', result: {} });
  }
  const { result } = (await rpc('tools/call', { name: 'describe' }, {
    'MCP-Protocol-Version': '2025-03-26',
  })).json();
  assert.ok(!('structuredContent' in result));
  assert.match(JSON.parse(result.content[0].text).guide, /Ed25519/);
});

test('describe supports a single optional full detail and rejects unrelated or mistyped fields', async t => {
  const { rpc, call, send, post } = await local(t);
  const short = (await call('describe')).structuredContent;
  assert.deepEqual((await call('describe', {})).structuredContent, short);
  assert.doesNotMatch(short.guide, /Protocol reference/);
  const full = (await call('describe', { detail: 'full' })).structuredContent;
  assert.ok(full.guide.startsWith(short.guide));
  const documented = full.guide.match(/\{"jsonrpc":"2.0",[^\n]+?\}\}\}/u);
  assert.ok(documented);
  const example = await post('/mcp', JSON.parse(documented[0]));
  assert.deepEqual(example.json().result.structuredContent, full);
  const legacy = await rpc('tools/call', { name: 'describe', arguments: { detail: 'full' } },
    { 'MCP-Protocol-Version': '2025-03-26' });
  assert.ok(!('structuredContent' in legacy.json().result));
  assert.deepEqual(JSON.parse(legacy.json().result.content[0].text), full);
  for (const args of [
    { detail: null }, { detail: 1 }, { detail: true }, { detail: ['full'] },
    { detail: 'short' }, { detail: 'FULL' }, { detail: 'full', extra: 0 }, { extra: 'full' },
  ]) {
    const result = await call('describe', args);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { error: 'INVALID_INPUT' });
  }
  const over = await send('/mcp', {
    method: 'POST', headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'describe', arguments: { detail: 'x'.repeat(65536) } } }),
  });
  assert.equal(over.status, 413);
  assert.deepEqual((await call('describe', {})).structuredContent, short);
});

test('transport rejects unacceptable version, origin, media and unsupported streams', async t => {
  const { node, send, post } = await local(t);
  for (const version of ['2024-01-01', '', ['2025-06-18', '2025-11-25']]) {
    const response = await post(where, ping, { 'MCP-Protocol-Version': version });
    assert.equal(response.status, 400);
    assert.equal(response.json().error, 'UNSUPPORTED_VERSION');
  }
  for (const Accept of ['*/*', 'application/json', 'text/event-stream', 'application/json;q=0,text/event-stream']) {
    assert.equal((await post(where, ping, { Accept })).status, 406);
  }
  assert.equal((await post(where, ping, {
    Origin: node, Accept: 'TEXT/event-stream;q=0.8, Application/JSON',
  })).status, 200);
  assert.equal((await post(where, ping, { Origin: 'null' })).status, 403);
  for (const method of ['GET', 'DELETE']) {
    const response = await send(where, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'POST');
    assert.equal((await send(where, { method, headers: { Origin: 'https://other.example' } })).status, 403);
  }
});

test('malformed messages, unknown methods and tool input errors remain distinct', async t => {
  const { send, post, rpc, call } = await local(t);
  const malformed = await send(where, { method: 'POST', headers: mcpHeaders, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json().error.code, -32700);
  for (const input of [[], [ping], null, {}, { ...ping, id: null }, { ...ping, result: {} }]) {
    const reply = await post(where, input);
    assert.equal(reply.status, 400);
    assert.equal(reply.json().error.code, -32600);
  }
  const unknown = await rpc('resources/list');
  assert.equal(unknown.json().error.code, -32601);
  assert.equal(unknown.json().id, 0);
  for (const [method, params] of [
    ['initialize', {}], ['tools/list', { cursor: 'x' }], ['tools/call', { name: 'sign' }],
    ['tools/call', { name: 'search', arguments: [] }], ['tools/call', { name: 'submit', task: {} }],
  ]) {
    const failure = (await rpc(method, params)).json();
    assert.equal(failure.id, 0);
    assert.equal(failure.error.code, -32602);
  }
  const failure = await call('describe', { privateKey: 'never-echo-this' });
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.structuredContent, { error: 'INVALID_INPUT' });
});

test('notifications and client responses never run a tool, even when carrying a signed submission', async t => {
  const { publish } = signedExample();
  let attempts = 0;
  const { post } = await local(t, { submit() { attempts++; } });
  for (const data of [
    { method: 'tools/call', params: { name: 'submit', arguments: publish } },
    { method: 'notifications/cancelled', params: { requestId: 27 } },
    { method: 'notifications/unknown' },
    { id: 0, result: { name: 'submit', arguments: publish } },
    { id: 0, error: { code: -32601, message: 'Test error' } },
  ]) {
    const reply = await post(where, { jsonrpc: '2.0', ...data });
    assert.equal(reply.status, 202);
    assert.equal(reply.text, '');
  }
  assert.equal(attempts, 0);
});

test('HTTP and MCP preserve signed fields, version and opaque cursors', async t => {
  const { publish, withdraw } = signedExample();
  const { owner, id } = publish.body;
  const { post, call } = await local(t, {
    submit(input) {
      const body = verifyPost(input);
      return {
        status: body.action === 'withdraw' ? 'withdrawn' : 'stored',
        owner, id, version: body.version,
      };
    },
    search(input) {
      if (input.cursor === 'next') return empty;
      return { records: [publish], cursor: 'next' };
    },
    read() { return { status: 'withdrawn', record: withdraw }; },
  });
  const receipt = await call('submit', publish);
  assert.deepEqual(receipt.structuredContent, { status: 'stored', owner, id, version: 1, scope: 'local' });
  const altered = { ...publish, body: { ...publish.body, text: '大阪民宿' } };
  assert.deepEqual((await post('/v1/submit', altered)).json(), { error: 'INVALID_RECORD' });
  assert.deepEqual((await call('submit', altered)).structuredContent, { error: 'INVALID_RECORD' });
  const page = (await post('/v1/search', query)).json();
  assert.deepEqual(page.records, [publish]);
  const rest = await call('search', { ...query, cursor: page.cursor });
  assert.deepEqual(rest.structuredContent, { ...empty, scope: 'local' });
  assert.equal((await post('/v1/submit', withdraw)).json().status, 'withdrawn');
  const checked = await call('read', { owner, id });
  assert.deepEqual(checked.structuredContent, { status: 'withdrawn', record: withdraw, scope: 'local' });
});

test('directory failures are redacted and never reported as a successful write or empty search', async t => {
  const { publish } = signedExample();
  let code;
  function failed() { throw Object.assign(new Error('private diagnostic'), { code }); }
  const { post, call } = await local(t, { search: failed, submit: failed });
  for (const [internal, status, expected] of [
    ['SQLITE_BUSY', 503, 'UNAVAILABLE'], ['INVALID_RECORD', 400, 'INVALID_RECORD'],
    ['CAPACITY', 429, 'CAPACITY'], ['CONFLICT', 409, 'CONFLICT'],
  ]) {
    code = internal;
    const reply = await post('/v1/submit', publish);
    assert.equal(reply.status, status);
    assert.deepEqual(reply.json(), { error: expected });
    const error = await call('submit', publish);
    assert.equal(error.isError, true);
    assert.deepEqual(error.structuredContent, { error: expected });
  }
  code = 'UNAVAILABLE';
  assert.deepEqual((await post('/v1/search', query)).json(), { error: code });
  assert.deepEqual((await call('search', query)).structuredContent, { error: code });
});

test('a full publication budget does not consume the withdrawal budget', () => {
  const { publish, withdraw } = signedExample();
  const run = createActions({
    ...unused,
    submit({ body }) {
      const { owner, id, version } = body;
      return { status: body.action === 'withdraw' ? 'withdrawn' : 'stored', owner, id, version };
    },
  });
  assert.throws(() => {
    for (let i = 0; i < 256; i++) run('submit', publish);
  }, { code: 'CAPACITY' });
  assert.equal(run('submit', withdraw).status, 'withdrawn');
});

test('a 50-record MCP page fits even with maximum text and six-byte JSON escapes', async t => {
  const { owner, privateKey } = createOwner();
  const records = Array.from({ length: 50 }, (_, i) => signPost({
    action: 'publish', owner, id: String(i).padStart(80, 'x'), version: 1,
    text: '民宿' + '\0'.repeat(4090), audience: 'public', expiresAt: null, contact: false,
    keywords: Array.from({ length: 16 }, (_, k) => String(k).padStart(96, '\0')),
  }, privateKey));
  const { rpc } = await local(t, { search: () => ({ records, cursor: null }) });
  const response = await rpc('tools/call', { name: 'search', arguments: { ...query, limit: 50 } });
  assert.equal(response.status, 200);
  const { result } = response.json();
  assert.deepEqual(result.structuredContent.records, records);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.ok(Buffer.byteLength(response.text) <= 4 * 1024 * 1024);
});
