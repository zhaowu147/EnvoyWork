import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { create, list, post, send, site, submit } from './local.mjs';

const json = { 'Content-Type': 'application/json' };
const max = 2 * 1024 * 1024;

test('a declared oversized upload is refused even when the sender waits before transmitting', async t => {
  const { origin } = await site(t);
  const req = request(origin, {
    path: '/v1/action', method: 'POST', agent: false, headers: { ...json, 'Content-Length': max + 1 },
  });
  t.after(() => req.destroy());
  const pending = once(req, 'response');
  req.flushHeaders();
  const [res] = await pending;
  assert.equal(res.statusCode, 413);
  const body = [];
  for await (const chunk of res) body.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(body)), { ok: false, error: 'LIMIT' });
  req.destroy();
});

test('the full body including the MCP envelope is bounded for chunked and fixed-length input', async t => {
  const { owner, packet, origin, act } = await site(t);
  const signed = await packet(owner, create);
  for (const path of ['/v1/action', '/mcp']) {
    const wrap = value => path === '/v1/action' ? value : {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'trade', arguments: { packet: value } },
    };
    const first = Buffer.from(JSON.stringify(wrap(signed)));
    const excess = Buffer.alloc(max - first.length + 1, 32);
    for (const data of [{ body: Buffer.concat([first, excess]) }, { chunks: [first, excess] }]) {
      const reply = await send(origin, path, { method: 'POST', headers: json, ...data });
      assert.equal(reply.status, 413);
      assert.deepEqual(reply.json(), { ok: false, error: 'LIMIT' });
    }
    const body = Buffer.from(JSON.stringify(wrap(await packet(owner, list))));
    const allowed = await send(origin, path, {
      method: 'POST', headers: json, chunks: [body, Buffer.alloc(max - body.length, 32)],
    });
    assert.equal(allowed.status, 200);
    const result = path === '/v1/action' ? allowed.json() : JSON.parse(allowed.json().result.content[0].text);
    assert.deepEqual(result, { ok: true, result: { spaces: [], next: null } });
  }
  assert.deepEqual(await act(owner, list), { spaces: [], next: null });
});

// An interim response proves that the service accepted each request's headers.
// Hold the final byte back so the gateway cannot commit the apparent write.
async function hold(t, origin, packet) {
  const body = Buffer.from(JSON.stringify(packet));
  const req = request(origin, {
    method: 'POST', path: '/v1/action', agent: false,
    headers: { ...json, Expect: '100-continue', 'Content-Length': body.length + 1 },
  });
  req.on('error', () => {});
  t.after(() => req.destroy());
  const ready = once(req, 'continue');
  req.flushHeaders();
  await ready;
  req.write(body);
  return req;
}

test('both paths share 16 slots and release them on abort without a partial write', async t => {
  const { origin, owner, packet, act } = await site(t);
  const write = await packet(owner, create);
  const held = await Promise.all(Array.from({ length: 16 }, () => hold(t, origin, write)));
  for (const path of ['/v1/action', '/mcp']) {
    const result = await post(origin, path, write);
    assert.equal(result.status, 429);
    assert.equal(result.headers['retry-after'], '1');
    assert.deepEqual(result.json(), { ok: false, error: 'LIMIT' });
  }
  await Promise.all(held.map(req => new Promise(resolve => {
    req.once('close', resolve);
    req.destroy();
  })));
  const answer = await act(owner, list, true);
  assert.deepEqual(answer, { spaces: [], next: null });
  assert.equal((await act(owner, create)).seq, 1);
});

test('shutdown drains a partial request without accepting the write or hanging', async t => {
  const { origin, owner, packet, close, reopen } = await site(t);
  const pending = await hold(t, origin, await packet(owner, create));
  const ended = new Promise(resolve => pending.once('close', resolve));
  const stopped = close();
  const unexpected = [];
  pending.on('response', res => {
    unexpected.push(res.statusCode);
    res.resume();
  });
  pending.end(' ');
  await Promise.all([stopped, ended]);
  assert.ok(unexpected.every(status => status === 503));
  const next = await reopen();
  const state = await submit(next.origin, await packet(owner, list));
  assert.deepEqual(state, { ok: true, result: { spaces: [], next: null } });
});
