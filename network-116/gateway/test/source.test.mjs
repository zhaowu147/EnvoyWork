import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createOwner, signPost, verifyPost } from '../../core/index.mjs';
import { hashMail, verifyReceipt } from '../../core/mail.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMailbox } from '../../mailbox/index.mjs';
import { locator, recipient, status } from '../../mailbox/test/helpers.mjs';
import { createGateway } from '../index.mjs';
import { createMail } from '../mail.mjs';
import { jsonHeaders, local, mcpHeaders } from './local.mjs';

const origin = 'http://127.0.0.1:18101';
const header = 'X-EnvoyWork-Source';
const forged = { [header]: ['192.0.2.1', '192.0.2.2'], Forwarded: 'for=unknown', 'X-Forwarded-For': 'invalid' };

async function unix(t, proxySocket = true) {
  // Keep the socket path short on both Darwin and Linux.
  const root = mkdtempSync('/tmp/ew-source-');
  const runtime = join(root, 'run');
  mkdirSync(runtime);
  chmodSync(runtime, 0o750);
  const socketPath = join(runtime, 'gateway.sock');
  const mailbox = openMailbox({ path: join(root, 'mail.sqlite') });
  const directory = openDirectory({ path: join(root, 'directory.sqlite') });
  const servers = [];
  const sources = new Set();
  const service = {
    key: mailbox.key,
    handle(input, source) {
      sources.add(source);
      return mailbox.handle(input, source);
    },
  };
  t.after(async () => {
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    mailbox.close();
    directory.close();
    rmSync(root, { recursive: true, force: true });
  });
  const server = createGateway({ directory, origin, mailbox: service, proxySocket });
  servers.push(server);
  server.listen(socketPath);
  await once(server, 'listening');
  chmodSync(socketPath, 0o660);

  // Two loopback listeners share one backend. Forward only protocol fields,
  // never an identity claimed by the HTTP client.
  async function proxy(host) {
    const frontend = createServer((req, res) => {
      const headers = { [header]: req.socket.remoteAddress };
      for (const name of ['content-type', 'accept', 'mcp-protocol-version']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const upstream = request({ socketPath, method: req.method, path: req.url, headers }, reply => {
        res.writeHead(reply.statusCode);
        reply.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    servers.push(frontend);
    frontend.listen(0, host);
    await once(frontend, 'listening');
    return { host, port: frontend.address().port };
  }
  return { key: mailbox.key, backend: { socketPath }, proxy, sources, directory };
}

async function requestJSON(target, path, headers, input) {
  const req = request({ ...target, method: 'POST', path, headers, agent: false, timeout: 5000 });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.end(JSON.stringify(input));
  const [res] = await once(req, 'response');
  const parts = [];
  for await (const part of res) parts.push(part);
  return { code: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString()) };
}

async function post(target, input, extra = {}, mcp = false) {
  if (!mcp) return requestJSON(target, '/v5/mail', { ...jsonHeaders, ...extra }, input);
  const { code, body } = await requestJSON(target, '/mcp', { ...mcpHeaders, ...extra }, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mail', arguments: input },
  });
  assert.equal(code, 200);
  return { code, body: body.result.structuredContent };
}

function publicLookup(directory) {
  const { owner, privateKey } = createOwner();
  const record = signPost({
    action: 'publish', owner, id: 'sample', version: 1, audience: 'public', text: 'synthetic',
    keywords: [], contact: false, expiresAt: null,
  }, privateKey);
  assert.equal(directory.submit(record).status, 'stored');
  return async target => {
    const { code, body } = await requestJSON(target, '/v1/search', jsonHeaders, { terms: ['synthetic'] });
    assert.equal(code, 200);
    assert.ok(body.scope === 'local' && body.records.length === 1 && body.cursor === null);
    const [found] = body.records;
    assert.ok(verifyPost(found).owner === owner && found.signature === record.signature);
  };
}

test('TCP ignores all claimed sources and refuses accidental proxy mode', async t => {
  const mailbox = openMailbox({ path: ':memory:' });
  t.after(() => mailbox.close());
  const input = status(recipient().packet());
  let direct = 0;
  const service = {
    key: mailbox.key,
    handle(value, source) {
      if (source === '127.0.0.1') direct++;
      return mailbox.handle(value, source);
    },
  };
  assert.throws(() => createMail(mailbox, { proxySocket: 'yes' }), /INVALID_PROXY_SOCKET/);
  const tcp = await local(t, {}, { mailbox: service });
  assert.equal((await tcp.post('/v5/mail', input, forged)).status, 200);
  const rpc = await tcp.rpc('tools/call', { name: 'mail', arguments: input }, { [header]: '::1' });
  assert.equal(rpc.json().result.isError, false);
  assert.equal(direct, 2);
  const wrong = await local(t, {}, { mailbox: service, origin, proxySocket: true });
  assert.equal((await wrong.post('/v5/mail', input, { [header]: '::1' })).status, 503);
  const { backend, sources } = await unix(t, false);
  assert.equal((await post(backend, input, { [header]: '::1' })).code, 503);
  assert.equal(sources.size, 0);
});

test('Unix requires one unambiguous bare IP and canonicalizes equivalent spellings', async t => {
  const { backend, sources } = await unix(t);
  const input = status(recipient().packet());
  const valid = { [header]: '192.0.2.1' };
  for (const headers of [
    {}, { [header]: ['::1', '::1'] }, { [header]: ['::1', '192.0.2.1'] },
    { ...valid, Forwarded: 'for=unknown' }, { ...valid, 'X-Forwarded-For': '::1' },
    { ...valid, 'X-Real-IP': '::1' },
    ...['', 'a', '127.1', '010.0.0.1', '::1, ::1', 'fe80::1%en0', '[::1]', '127.0.0.1:7',
      '2001:db8:: g', '255.256.0.1'].map(value => ({ [header]: value })),
  ]) {
    const response = await post(backend, input, headers);
    assert.equal(response.code, 400);
    assert.equal(response.body.error, 'INVALID_INPUT');
  }
  assert.equal((await post(backend, input, {}, true)).body.error, 'INVALID_INPUT');
  assert.equal(sources.size, 0);
  for (const value of ['192.0.2.1', '::FFFF:c000:201', '::ffff:192.0.2.1', '2001:0DB8:0::1', '2001:db8::1']) {
    assert.equal((await post(backend, input, { [header]: value })).code, 200);
  }
  assert.equal(sources.size, 2);
  assert.ok(sources.has('192.0.2.1') && sources.has('2001:db8::1'));
});

test('one Unix gateway separates sources and preserves concurrent search, pull and ack after put exhaustion', async t => {
  // Keep requests in one accounting minute. Gateway token buckets still run in real time.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { key, sources, proxy, directory } = await unix(t);
  const lookup = publicLookup(directory);
  const first = await proxy('127.0.0.1');
  const second = await proxy('::1');
  const box = recipient();
  const packet = box.packet();
  const put = { action: 'put', packet };
  async function accepted(target, input, state, mcp = false) {
    const { code, body } = await post(target, input, forged, mcp);
    assert.equal(code, 200);
    const receipt = verifyReceipt(body, key);
    assert.ok(receipt.request === hashMail(input));
    assert.equal(receipt.result.state, state);
    return receipt.result;
  }
  const reserve = box.control({ key }, 'reserve', { x: box.encryption.x, until: now + 60_000 });
  await accepted(first, reserve, 'reserved');
  // Reuse one packet so the per-box limit on new items stays independent.
  for (let i = 0; i < 240; i++) {
    if (i && i % 10 === 0) await wait(210);
    await accepted(first, put, 'stored', i % 2 === 0);
  }
  const limited = await post(first, put, { [header]: '::1' });
  assert.equal(limited.code, 429);
  assert.equal(limited.body.error, 'CAPACITY');
  assert.equal(sources.size, 1);
  const [denied, items] = await Promise.all([
    post(first, put, {}, true),
    accepted(first, box.control({ key }, 'pull'), 'items', true),
    accepted(second, put, 'stored'),
    lookup(first),
    lookup(second),
  ]);
  assert.equal(denied.body.error, 'CAPACITY');
  assert.ok(sources.size === 2 && sources.has('127.0.0.1') && sources.has('::1'));
  assert.ok(items.packets.length === 1 && hashMail(items.packets[0]) === hashMail(packet));
  const ack = box.control({ key }, 'ack', locator(packet));
  await Promise.all([accepted(first, ack, 'taken'), lookup(first)]);
  await accepted(second, status(packet), 'taken', true);
});
