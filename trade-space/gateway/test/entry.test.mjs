import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { newId } from '../../protocol/client.mjs';
import { create, list, post, rpc, send, site, submit, version } from './local.mjs';

const json = { 'Content-Type': 'application/json' };
const call = 'tools/call';

test('the public file allowlist has two home URLs and no private or nested aliases', async t => {
  const { origin } = await site(t);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  const assets = [
    ['/', 'web/index.html', 'text/html'], ['/index.html', 'web/index.html', 'text/html'],
    ['/web/site.css', 'web/site.css', 'text/css'], ['/web/app.mjs', 'web/app.mjs', 'text/javascript'],
    ['/protocol/client.mjs', 'protocol/client.mjs', 'text/javascript'], ['/SKILL.md', 'SKILL.md', 'text/markdown'],
  ];
  for (const [path, file, type] of assets) {
    const res = await send(origin, path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['content-type'], type + '; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
    const source = await readFile(new URL('../../' + file, import.meta.url), 'utf8');
    if (file === 'SKILL.md') {
      // Only the conversation guide is public on this provider.
      assert.equal(createHash('sha256').update(res.text).digest('hex'),
        'ef6bfa9a2d2d17e5eb4703f867c597fb852d79c597c9f45be3fa4974dc728321');
      assert.ok(source.endsWith(res.text));
      assert.doesNotMatch(res.text, /trade-3\.[235]|"op":"offer"/);
    } else assert.ok(res.text === source);
  }
  for (const path of ['/web/index.html', '/web/web/app.mjs', '/web/', '/store/index.mjs',
    '/gateway/index.mjs', '/protocol/verify.mjs', '/state.sqlite', '/web/../server.mjs',
    '/web/%2e%2e/server.mjs', '/v1/provider?space=example', '/SKILL.md?query', '/favicon.ico']) {
    const res = await send(origin, path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(res.json(), { ok: false, error: 'NOT_FOUND' });
  }
});

test('common MCP versions return the same provider, policy and full guide as HTTP', async t => {
  const { origin, provider, reviewer } = await site(t);
  const info = (await send(origin, '/v1/provider')).json();
  const guide = (await send(origin, '/SKILL.md')).text;
  assert.deepEqual(info, { v: 1, provider, rules: 'trade-3.1', policy: info.policy, reviewer: reviewer.address });
  assert.match(info.policy, /admit.*operator.*earlier events.*version.*after closure.*logged.*life of this store.*no fees/);
  assert.match(guide, /Reuse existing permission/);
  assert.match(guide, /"op":"receipt","target":"ORIGINAL_RID"/);
  assert.doesNotMatch(guide, /\p{Script=Han}/u);
  for (const value of [version, '2025-06-18', '2025-03-26', '2099-01-01']) {
    const init = await post(origin, '/mcp', {
      jsonrpc: '2.0', id: 'first', method: 'initialize',
      params: { protocolVersion: value, clientInfo: { name: 'local', version: '1' }, capabilities: {} },
    });
    const selected = value.startsWith('2099') ? version : value;
    const hello = init.json();
    assert.equal(hello.id, 'first');
    assert.equal(hello.result.protocolVersion, selected);
    assert.deepEqual(hello.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.headers['mcp-session-id'], undefined);
    const notified = await rpc(origin, 'notifications/initialized', {}, null, selected);
    assert.equal(notified.status, 202);
    assert.equal(notified.size, 0);
    const listed = (await rpc(origin, 'tools/list', {}, 2, selected)).json().result;
    assert.deepEqual(listed.tools.map(tool => tool.name), ['describe', 'trade']);
    assert.equal(listed.tools[0].annotations.readOnlyHint, true);
    assert.equal(listed.tools[1].annotations.readOnlyHint, false);
    assert.equal(listed.tools[1].annotations.destructiveHint, true);
    assert.deepEqual(listed.tools[1].inputSchema.required, ['packet']);
    const description = (await rpc(origin, call, { name: 'describe', arguments: {} }, 3, selected)).json();
    assert.equal(description.result.isError, false);
    assert.deepEqual(JSON.parse(description.result.content[0].text), { provider: info, guide });
  }
});

test('invalid RPC, notifications and mismatched versions cannot trigger even a signed write', async t => {
  const { origin, owner, packet, act } = await site(t);
  const signed = await packet(owner, create);
  const params = { name: 'trade', arguments: { packet: signed } };
  const ignored = await rpc(origin, call, params, null);
  assert.equal(ignored.status, 202);
  assert.equal(ignored.size, 0);
  assert.equal((await rpc(origin, call, params, 1, '2099-01-01')).status, 400);
  assert.equal((await rpc(origin, 'other', params)).json().error.code, -32601);
  for (const invalid of [{ ...params, sideEffect: true }, { ...params, name: 'unknown' },
    { ...params, arguments: { packet: signed, privateKey: 'never echo this marker' } },
    { name: 'describe', arguments: { packet: signed } }]) {
    const reply = await rpc(origin, call, invalid);
    assert.equal(reply.json().error.code, -32602);
    assert.ok(!reply.text.includes(signed.signature));
    assert.ok(!reply.text.includes('never echo this marker'));
  }
  const duplicate = await send(origin, '/mcp', {
    method: 'POST', headers: json, body: '{"jsonrpc":"2.0","id":1,"id":2,"method":"tools/list"}',
  });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.json().error.code, -32700);
  for (const message of [null, [], {}, { jsonrpc: '2.0', method: call, params, id: {} }]) {
    assert.equal((await post(origin, '/mcp', message)).json().error.code, -32600);
  }
  assert.deepEqual(await act(owner, list), { spaces: [], next: null });
});

test('host, origin, media, method and JSON checks run before execution on both paths', async t => {
  const { origin, owner, packet, act } = await site(t);
  const signed = await packet(owner, create);
  const foreign = 'http://127.0.0.1:1';
  for (const path of ['/v1/action', '/mcp']) {
    const data = path === '/mcp'
      ? { jsonrpc: '2.0', id: 1, method: call, params: { name: 'trade', arguments: { packet: signed } } }
      : signed;
    for (const headers of [{ Host: 'localhost' }, { Origin: foreign }, { Origin: 'null' },
      { Origin: [origin, origin] }, { 'Sec-Fetch-Site': 'cross-site' }, { Authorization: 'not-accepted' }]) {
      const result = await post(origin, path, data, headers);
      assert.equal(result.status, 403);
      assert.deepEqual(result.json(), { ok: false, error: 'DENIED' });
      assert.equal(result.headers['access-control-allow-origin'], undefined);
    }
    for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Encoding': 'gzip' }]) {
      assert.equal((await post(origin, path, data, headers)).status, 415);
    }
    for (const method of ['OPTIONS', 'GET']) {
      const reply = await send(origin, path, { method });
      assert.equal(reply.status, 405);
      assert.equal(reply.headers.allow, 'POST');
    }
    const encoded = Buffer.from(JSON.stringify(data));
    const broken = Buffer.concat([Buffer.from([0xff]), encoded]);
    const reply = await send(origin, path, { method: 'POST', headers: json, body: broken });
    assert.equal(reply.status, 400);
  }
  const repeated = JSON.stringify(signed).replace('"v":1', '"v":1,"\\u0076":1');
  const reply = await send(origin, '/v1/action', { method: 'POST', headers: json, body: repeated });
  assert.deepEqual(reply.json(), { ok: false, error: 'INVALID' });
  assert.deepEqual(await act(owner, list), { spaces: [], next: null });
  const same = await post(origin, '/v1/action', signed, { Origin: origin, 'Content-Type': 'application/json; charset=utf-8' });
  assert.equal(same.status, 200);
});

test('transport changes never bypass verification, freshness or provider binding', async t => {
  const { origin, owner, packet } = await site(t);
  const good = await packet(owner, create);
  const stale = await packet(owner, create, { at: Date.now() - 301_000 });
  const wrong = await packet(owner, { op: 'preview', space: newId() });
  for (const [value, error, status] of [
    [{ ...good, provider: newId() }, 'INVALID', 400],
    [{ ...good, action: { ...create, role: 'seller' } }, 'INVALID', 400],
    [{ ...good, privateKey: 'marker' }, 'INVALID', 400],
    [stale, 'EXPIRED', 410], [wrong, 'NOT_FOUND', 404],
  ]) {
    for (const mcp of [false, true]) {
      assert.deepEqual(await submit(origin, value, mcp, status), { ok: false, error });
    }
  }
});

test('the documented MCP exchange and guide examples work without a private key in tool arguments', async t => {
  const { origin, owner, guest, act } = await site(t);
  const manual = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const exchange = manual.match(/```jsonl\n([\s\S]*?)\n```/);
  assert.ok(exchange);
  let guide;
  for (const line of exchange[1].split('\n')) {
    const message = JSON.parse(line);
    const headers = message.method === 'initialize' ? {} : { 'MCP-Protocol-Version': version };
    const res = await post(origin, '/mcp', message, headers);
    if (!Object.hasOwn(message, 'id')) {
      assert.equal(res.status, 202);
      continue;
    }
    assert.equal(res.status, 200);
    const { result } = res.json();
    if (message.method === 'initialize') assert.equal(result.protocolVersion, version);
    if (message.method === 'tools/call') guide = JSON.parse(result.content[0].text).guide;
  }
  const actions = [...guide.matchAll(/\{"op":"\w+"[^{}]*\}/g)].map(match => JSON.parse(match[0]));
  const sample = op => actions.find(action => action.op === op);
  const { space } = await act(owner, sample('create'), true);
  const { creator } = await act(guest, { ...sample('preview'), space });
  await act(guest, { ...sample('request'), space, creator }, true);
  await act(owner, { ...sample('admit'), space, candidate: guest.address });
  assert.equal((await act(guest, { ...sample('history'), space }, true)).state, 'open');
  assert.equal((await act(owner, sample('list'))).spaces[0].space, space);
});
