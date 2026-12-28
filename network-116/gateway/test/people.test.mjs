import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { newPeopleRequest, peopleSchema } from '../../core/people.mjs';
import { createGateway } from '../index.mjs';
import { jsonHeaders, local, mcpHeaders, unused } from './local.mjs';

const epoch = 'A'.repeat(22);
const other = 'g'.repeat(22);
const origin = 'http://127.0.0.1:7171';
const peer = 'http://127.0.0.1:7172';
const pair = pairId(origin, peer);
const lookup = '/v1/search';
const old = { terms: ['民宿'] };

function query() {
  return {
    mode: 'people', requestId: newPeopleRequest(epoch),
    must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']], limit: 5,
  };
}

function page({ mode, requestId }, records = [], cursor = null) {
  return { mode, requestId, records, cursor };
}

function author() {
  const { owner, privateKey } = createOwner();
  return (id, changes) => signPost({
    action: 'publish', id, owner, version: 1, text: '京都民宿，中日双语',
    keywords: ['民泊運営'], audience: 'public', expiresAt: null, contact: false, ...changes,
  }, privateKey);
}

async function refused(client, input, code, status = 400) {
  const http = await client.post(lookup, input);
  assert.equal(http.status, status);
  if (status === 429) assert.equal(http.headers['retry-after'], '1');
  assert.deepEqual(http.json(), { error: code });
  const rpc = await client.call('search', input);
  assert.equal(rpc.isError, true);
  assert.deepEqual(rpc.structuredContent, { error: code });
}

test('both modes advertise anonymous lookup on all entries, with one search tool and actionable examples', async t => {
  for (const paired of [false, true]) {
    const calls = [];
    const record = author()('kyoto', paired ? { pair } : {});
    const example = author()('guesthouse', {
      text: 'I ran an inn in Kyoto and am bilingual.', keywords: ['guesthouse'], ...(paired ? { pair } : {}),
    });
    const { send, post, rpc, call } = await local(t, {
      peopleEpoch: epoch, changes() {},
      search(input) {
        calls.push(input);
        return input.mode ? page(input, [example]) : { records: [record], cursor: null };
      },
    }, paired ? { origin, peer } : {});
    const info = (await send('/')).json();
    assert.deepEqual(info.people, { version: 1, epoch });
    assert.equal(info.phase, paired ? 3 : 1);
    assert.deepEqual(info.capabilities, ['search', 'read', 'submit', 'describe']);
    assert.deepEqual((await send('/.well-known/envoywork.json')).json(), info);
    const guide = (await send('/agent/v1/SKILL.md')).text;
    assert.deepEqual((await call('describe')).structuredContent, { ...info, guide });
    const { guide: full } = (await call('describe', { detail: 'full' })).structuredContent;
    assert.ok(full.startsWith(guide));
    for (const part of [epoch, 'Anonymous search', '"mode":"people"', 'For people, omit terms.']) {
      assert.ok(guide.includes(part), part);
    }
    for (const part of ['synonyms', 'First page', 'next page', 'Retry', 'author tags', 'post text', '120 seconds']) {
      assert.ok(full.includes(part), part);
    }
    const tools = (await rpc('tools/list', {})).json().result.tools;
    assert.equal(tools.length, 4);
    const { inputSchema } = tools.find(tool => tool.name === 'search');
    assert.equal(inputSchema.type, 'object');
    assert.deepEqual(inputSchema.oneOf[0].required, ['terms']);
    assert.deepEqual(inputSchema.oneOf[1], peopleSchema);

    const input = JSON.parse(guide.match(/\{"mode":"people",[^{}]+\}/u)[0]);
    assert.deepEqual(input, { mode: 'people', requestId: 'E.T.R', must: [['inn', 'guesthouse']] });
    assert.match(guide, /people\.epoch for search.*Unix ms.*16 fresh random bytes.*unpadded base64url/);
    input.requestId = newPeopleRequest(info.people.epoch);
    const expected = { ...page(input, [example]), scope: 'local' };
    const first = await post(lookup, input);
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.deepEqual(first.json(), expected);
    assert.deepEqual((await call('search', input)).structuredContent, expected);
    const legacyRpc = await rpc('tools/call', { name: 'search', arguments: input },
      { 'MCP-Protocol-Version': '2025-03-26' });
    assert.deepEqual(JSON.parse(legacyRpc.json().result.content[0].text), expected);
    assert.deepEqual((await call('search', old)).structuredContent,
      { records: [record], cursor: null, scope: 'local' });
    assert.deepEqual(calls, [input, input, input, old]);
  }
});

test('no people capability on a legacy directory, and no implicit downgrade in either direction', async t => {
  const calls = [];
  const client = await local(t, { search(input) { calls.push(input); return { records: [], cursor: null }; } });
  assert.ok(!Object.hasOwn((await client.send('/')).json(), 'people'));
  const tools = (await client.rpc('tools/list', {})).json().result.tools;
  assert.deepEqual(tools.find(tool => tool.name === 'search').inputSchema.required, ['terms']);
  await refused(client, query(), 'UNSUPPORTED', 404);
  assert.equal(calls.length, 0);
  for (const peopleEpoch of [null, 1, '', epoch + '=', 'a'.repeat(22)]) {
    assert.throws(() => createGateway({ directory: { ...unused, peopleEpoch } }), /INVALID_DIRECTORY/);
  }
  const wrong = await local(t, { peopleEpoch: epoch, search: () => page(query()) });
  await refused(wrong, old, 'UNAVAILABLE', 503);
});

test('reject mixed shapes, bad epochs, invalid groups, cursors, ambiguous keys and stale requests before lookup', async t => {
  let calls = 0;
  const client = await local(t, { peopleEpoch: epoch, search() { calls++; } });
  const input = query();
  const dated = offset => [epoch, Date.now() + offset, epoch].join('.');
  for (const changed of [
    { mode: 'post' }, { mode: null }, { ...old }, { owner: null },
    { must: [] }, { must: [['a'], ['A', 'b']] }, { must: [['x'.repeat(97)]] },
    { prefer: [['民宿']] }, { limit: 21 }, { limit: 1.5 }, { cursor: '\u0085' },
    { cursor: '😀'.repeat(257) }, { cursor: null }, { cursor: '' },
    { requestId: newPeopleRequest(other) }, { requestId: dated(-121000) },
    { requestId: dated(40000) }, { requestId: 'missing' }, { untrusted: 'do not echo' },
  ]) await refused(client, { ...input, ...changed }, 'INVALID_INPUT');

  const duplicate = JSON.stringify(input).replace('{"mode"', '{"\\u006dode":"legacy","mode"');
  const http = await client.send(lookup, { method: 'POST', headers: jsonHeaders, body: duplicate });
  assert.equal(http.status, 400);
  const rpc = await client.send('/mcp', {
    method: 'POST', headers: mcpHeaders,
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":' + duplicate + '}}',
  });
  assert.equal(rpc.json().error.code, -32700);
  assert.equal(calls, 0);
});

test('only exact signed matching pages leave HTTP or MCP, owner expansion may repeat an address only', async t => {
  let result;
  const client = await local(t, { peopleEpoch: epoch, search: () => result });
  const publish = author();
  const a = publish('a');
  const b = publish('b');
  const high = author()('high', { text: '中日双语民宿入住指南' });
  const input = query();
  const valid = page(input, [high, a]);
  for (const changes of [
    { mode: 'posts' }, { requestId: newPeopleRequest(epoch) }, { cursor: 'x'.repeat(257) },
    { cursor: 'bad\n' }, { cursor: 1 }, { extra: true }, { records: [a, b] },
    { records: [a, high] }, { records: [publish('x', { text: '无关', keywords: [] })] },
    { records: [publish('x', { pair })] }, { records: [publish('x', { expiresAt: 1 })] },
    { records: [{ ...a, body: { ...a.body, text: '改写' } }] },
  ]) {
    result = { ...valid, ...changes };
    await refused(client, input, 'UNAVAILABLE', 503);
  }
  result = valid;
  await refused(client, { ...input, limit: 1 }, 'UNAVAILABLE', 503);
  result = { records: [a], cursor: null };
  await refused(client, input, 'UNAVAILABLE', 503);
  const expand = { ...input, owner: a.body.owner, cursor: 'one' };
  for (const records of [[b, a], [a, a], [high]]) {
    result = page(expand, records);
    await refused(client, expand, 'UNAVAILABLE', 503);
  }
  result = page(expand, [a], 'one');
  await refused(client, expand, 'UNAVAILABLE', 503);
  result = page(expand, [a, b], '😀'.repeat(256));
  assert.deepEqual((await client.call('search', expand)).structuredContent, { ...result, scope: 'local' });
});

test('bounded lookup failures preserve refusal codes over HTTP and MCP without leaking query details', async t => {
  let code;
  let calls = 0;
  const client = await local(t, {
    peopleEpoch: epoch,
    search() {
      calls++;
      throw Object.assign(new Error('private diagnostics'), { code });
    },
  });
  const input = query();
  code = 'CAPACITY';
  await refused(client, input, code, 429);
  assert.equal(calls, 2, 'one request per transport, no hidden retry');
  code = 'INVALID_INPUT';
  await refused(client, { ...input, cursor: 'invalid' }, code);
  code = 'DATABASE_ERROR';
  await refused(client, input, 'UNAVAILABLE', 503);
  assert.equal(calls, 6);
});
