import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, sign } from '../../protocol/client.mjs';
import { start } from '../index.mjs';

export const rules = 'trade-3.1';
export const create = { op: 'create', title: 'Illustration review', role: 'buyer', rules };
export const list = { op: 'list', after: '' };
export const version = '2025-11-25';

export async function site(t, { rules: explicit, disputes = explicit === 'trade-3.5', simulation = disputes } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'trade-gateway-'));
  const dir = simulation ? join(root, 'trade') : root;
  const escrowDir = simulation ? join(root, 'escrow') : undefined;
  const services = [];
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const reviewer = await generateIdentity();
  const arbitrator = disputes ? await generateIdentity() : undefined;
  const opts = {
    dir, reviewer: reviewer.address, arbitrator: arbitrator?.address, mode: 'create', port: 0, escrowDir, rules: explicit,
  };
  const service = await start(opts);
  services.push(service);
  async function reopen() {
    const next = await start({ ...opts, mode: 'existing' });
    services.push(next);
    return next;
  }
  const owner = await generateIdentity();
  const guest = await generateIdentity();
  const packet = (identity, action, settings) => sign(identity, service.provider, action, settings);

  async function act(identity, action, mcp = false, settings) {
    const answer = await submit(service.origin, await packet(identity, action, settings), mcp);
    assert.equal(answer.ok, true, answer.error);
    return answer.result;
  }
  async function open(role = 'buyer') {
    const selected = explicit ?? (disputes ? 'trade-3.3' : simulation ? 'trade-3.2' : rules);
    const { space } = await act(owner, { ...create, rules: selected, role });
    await act(guest, { op: 'request', creator: owner.address, space, rules: selected }, true);
    const { seq } = await act(owner, { op: 'admit', candidate: guest.address, space });
    return { space, seq };
  }
  return { ...service, reopen, owner, guest, reviewer, arbitrator, packet, act, open, escrowDir };
}

export function send(origin, path, { method = 'GET', body, headers, chunks } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method, headers, agent: false, timeout: 5000 }, res => {
      const data = [];
      res.on('error', reject);
      res.on('data', chunk => data.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(data);
        const text = buf.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, size: buf.length, text,
          json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    for (const chunk of chunks ?? []) req.write(chunk);
    req.end(body);
  });
}

export function post(origin, path, value, headers) {
  return send(origin, path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value),
  });
}

export function rpc(origin, method, params, id = 1, protocol = version) {
  const message = { jsonrpc: '2.0', method, params };
  if (id !== null) message.id = id;
  return post(origin, '/mcp', message, {
    Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol,
  });
}

export async function submit(origin, packet, mcp = false, status = 200) {
  if (!mcp) {
    const reply = await post(origin, '/v1/action', packet);
    assert.equal(reply.status, status);
    return reply.json();
  }
  const reply = await rpc(origin, 'tools/call', { name: 'trade', arguments: { packet } });
  assert.equal(reply.status, 200);
  assert.ok(reply.size <= 2 * 1024 * 1024);
  const { result } = reply.json();
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  const envelope = JSON.parse(result.content[0].text);
  assert.equal(result.isError, !envelope.ok);
  return envelope;
}
