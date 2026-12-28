import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { createEncryptionKey, hashMail, mailId, signControl, signReceipt } from '../../core/mail.mjs';
import { openMailbox } from '../../mailbox/index.mjs';
import { createGateway } from '../index.mjs';
import { local, unused } from './local.mjs';

const path = '/v5/mail';
const forwarded = { 'X-Forwarded-For': '192.0.2.1', Forwarded: 'for=192.0.2.2' };

function status() {
  return { action: 'status', box: createOwner().owner, mid: mailId(), digest: hashMail({}) };
}

function service(transform = receipt => receipt) {
  const { owner: key, privateKey } = createOwner();
  const calls = [];
  function handle(input, source) {
    const { box, mid, digest } = input;
    const result = { state: 'missing', box, mid, digest, until: null, proof: null };
    const receipt = signReceipt({ key, request: hashMail(input), at: Date.now(), result }, privateKey);
    calls.push({ input, source, receipt });
    return transform(receipt);
  }
  return { mailbox: { key, handle }, calls };
}

async function tool(client, input) {
  const response = await client.rpc('tools/call', { name: 'mail', arguments: input }, forwarded);
  assert.equal(response.status, 200);
  const { result } = response.json();
  assert.ok(same(JSON.parse(result.content[0].text), result.structuredContent));
  return result;
}

test('mail is opt-in across both manifests, standalone guide, describe and tools/list', async t => {
  for (const mailbox of [undefined, service().mailbox]) {
    const client = await local(t, { search: () => ({ records: [], cursor: null }) }, { mailbox });
    const info = (await client.send('/')).json();
    assert.ok(same((await client.send('/.well-known/envoywork.json')).json(), info));
    const guide = (await client.send('/agent/v1/SKILL.md')).text;
    const description = (await client.rpc('tools/call', { name: 'describe' })).json().result;
    assert.ok(same(description.structuredContent, { ...info, guide }));
    const tools = (await client.rpc('tools/list', {})).json().result.tools;
    const names = ['describe', 'read', 'search', 'submit'];
    if (mailbox) {
      names.push('mail');
      const tool = tools.find(item => item.name === 'mail');
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.oneOf.length, 6);
      assert.ok(tool.inputSchema.oneOf.every(schema => schema.additionalProperties === false));
      assert.deepEqual(tool.annotations, {
        readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
      });
      assert.match(tool.description, /pinned key.*No plaintext.*Verify receipts.*no consent/);
      assert.ok(same(info.mail, { version: 1, key: mailbox.key }));
      assert.ok(info.endpoints.mail === client.node + path);
      assert.ok(guide.includes(mailbox.key) && guide.includes(client.node + path));
    } else {
      assert.ok(!('mail' in info) && !('mail' in info.endpoints));
      assert.equal((await client.post(path, status())).status, 404);
      const unknown = await client.rpc('tools/call', { name: 'mail', arguments: status() });
      assert.equal(unknown.json().error.code, -32602);
      const page = await client.post('/v1/search', { terms: ['a'] });
      assert.ok(same(page.json(), { scope: 'local', records: [], cursor: null }));
    }
    assert.ok(same(tools.map(item => item.name).sort(), names.sort()));
    assert.ok(same(info.capabilities.sort(), names));
  }
});

test('bad mailbox configuration is never advertised', () => {
  for (const mailbox of [null, false, {}, { key: createOwner().owner }, { key: 'not-a-key', handle() {} }]) {
    assert.throws(() => createGateway({ directory: unused, mailbox }), /INVALID_MAILBOX/);
  }
});

test('contact only permits the configured origins and the local service key, including peer-only routes', async t => {
  const origin = 'http://127.0.0.1:41701';
  const peer = 'http://127.0.0.1:41702';
  const outside = 'http://127.0.0.1:41703';
  const { mailbox } = service();
  const here = { node: origin, key: mailbox.key };
  const there = { node: peer, key: createOwner().owner };
  const { owner, privateKey } = createOwner();
  const route = { v: 1, box: createOwner().owner, x: createEncryptionKey().x, until: Date.now() + 60_000 };
  for (const paired of [false, true]) {
    for (const enabled of [false, true]) {
      let calls = 0;
      const client = await local(t, {
        changes() {},
        submit({ body }) {
          calls++;
          return { status: 'stored', owner, id: body.id, version: body.version };
        },
      }, { origin, peer: paired ? peer : undefined, mailbox: enabled ? mailbox : undefined });
      for (const [sites, allowed] of [
        [null, true], [[here], enabled], [[there], paired], [[here, there], paired && enabled],
        [[{ node: origin, key: there.key }], false], [[{ ...there, node: outside }], false],
      ]) {
        // The core will not sign a two-site route on a single-site post.
        if (!paired && sites?.length === 2) continue;
        const record = signPost({
          owner, id: mailId(), version: 1, action: 'publish', text: 'test', keywords: [],
          audience: 'public', expiresAt: null, contact: sites ? { ...route, sites } : false,
          ...(paired ? { pair: pairId(origin, peer) } : {}),
        }, privateKey);
        const before = calls;
        const http = await client.post('/v1/submit', record);
        const mcp = await client.call('submit', record);
        assert.equal(http.status, allowed ? 200 : 400);
        assert.equal(mcp.isError, !allowed);
        assert.equal(calls - before, allowed ? 2 : 0);
        if (!allowed) assert.deepEqual(http.json(), { error: 'INVALID_RECORD' });
      }
    }
  }
});

test('HTTP and MCP return exact signed receipts and use only the direct socket source', async t => {
  const { mailbox, calls } = service();
  const client = await local(t, {}, { mailbox });
  const input = status();
  const http = await client.post(path, input, forwarded);
  assert.equal(http.status, 200);
  assert.equal(http.headers['cache-control'], 'no-store');
  const rpc = await tool(client, input);
  assert.equal(rpc.isError, false);
  assert.equal(calls.length, 2);
  assert.ok(same(http.json(), calls[0].receipt));
  assert.ok(same(rpc.structuredContent, calls[1].receipt));
  assert.ok(calls.every(call => same(call.input, input) && call.source === '127.0.0.1'));
});

async function refused(client, input) {
  const http = await client.post(path, input);
  assert.ok(http.status >= 400);
  const rpc = await tool(client, input);
  assert.equal(rpc.isError, true);
  const { error } = http.json();
  assert.ok(['INVALID_INPUT', 'INVALID_RECORD', 'UNAVAILABLE'].includes(error));
  assert.ok(same(http.json(), { error }) && same(rpc.structuredContent, { error }));
}

test('notifications, extra plaintext and controls signed for another mailbox never reach storage', async t => {
  const { mailbox, calls } = service();
  const client = await local(t, {}, { mailbox });
  const notice = await client.post('/mcp', {
    jsonrpc: '2.0', method: 'tools/call', params: { name: 'mail', arguments: status() },
  });
  assert.equal(notice.status, 202);
  assert.equal(notice.text.length, 0);
  await refused(client, { ...status(), text: mailId() });
  const { owner: box, privateKey } = createOwner();
  await refused(client, signControl({
    action: 'pull', box, key: createOwner().owner, at: Date.now(), nonce: mailId(),
  }, privateKey));
  assert.equal(calls.length, 0);
});

test('invalid receipt signatures and private storage errors never escape either transport', async t => {
  for (const transform of [
    receipt => ({ ...receipt, signature: Buffer.alloc(64).toString('base64url') }),
    receipt => { throw new Error(JSON.stringify(receipt)); },
  ]) {
    const { mailbox, calls } = service(transform);
    await refused(await local(t, {}, { mailbox }), status());
    assert.equal(calls.length, 2);
  }
});

test('the shared delivery budget preserves pickup, status, acknowledgment and discard', async t => {
  const mailbox = openMailbox({ path: ':memory:' });
  t.after(() => mailbox.close());
  const client = await local(t, {}, { mailbox });
  const { owner: box, privateKey } = createOwner();
  const key = mailbox.key;
  const control = (action, extra) => signControl({
    action, box, key, at: Date.now(), nonce: mailId(), ...extra,
  }, privateKey);
  const reserve = control('reserve', { x: createEncryptionKey().x, until: Date.now() + 60_000 });
  assert.equal((await client.post(path, reserve)).status, 200);
  const packet = {
    box, mid: mailId(), at: Date.now(), enc: createEncryptionKey().x,
    ct: Buffer.alloc(48).toString('base64url'),
  };
  const second = { ...packet, mid: mailId() };
  const put = { action: 'put', packet };
  assert.equal((await client.post(path, put)).status, 200);
  assert.equal((await client.post(path, { action: 'put', packet: second })).status, 200);
  // Repeat the *same* packet, so the box's per-minute new-letter allowance
  // cannot be the reason for the gateway's refusal.
  let limited = false;
  for (let i = 0; i < 120; i++) {
    const response = await client.post(path, put);
    if (response.status === 429) {
      assert.equal(response.headers['retry-after'], '1');
      assert.deepEqual(response.json(), { error: 'CAPACITY' });
      limited = true;
      break;
    }
    assert.equal(response.status, 200);
  }
  assert.ok(limited);
  const ref = { mid: packet.mid, digest: hashMail(packet) };
  const status = { action: 'status', box, ...ref };
  const read = async input => (await tool(client, input)).structuredContent.body.result;
  assert.equal((await read(status)).state, 'stored');
  assert.equal((await read(control('pull'))).packets.length, 2);
  assert.equal((await read(control('ack', ref))).state, 'taken');
  const discard = control('discard', { mid: second.mid, digest: hashMail(second) });
  assert.equal((await read(discard)).state, 'discarded');
  assert.equal((await read(control('pull'))).packets.length, 0);
  const result = await client.rpc('tools/call', { name: 'mail', arguments: status },
    { 'MCP-Protocol-Version': '2025-03-26' });
  const { content, structuredContent } = result.json().result;
  assert.equal(structuredContent, undefined);
  assert.equal(JSON.parse(content[0].text).body.result.state, 'taken');
});
