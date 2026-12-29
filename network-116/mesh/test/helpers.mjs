import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { startMesh, startPortable } from '../index.mjs';

export const local = 'http://127.0.0.1:1';
export const peer = 'http://127.0.0.1:2';
export const epoch = () => randomBytes(16).toString('base64url');
export const pair = pairId(local, peer);
export const manifest = '/.well-known/envoywork.json';

export async function until(predicate, limit = 4000) {
  const deadline = performance.now() + limit;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'mesh condition timed out');
    await sleep(10);
  }
}

export function item(id, action = 'publish', group = pair, fields = {}) {
  const { owner, privateKey } = createOwner();
  const body = { owner, id, action, version: 1 };
  if (group !== null) body.pair = group;
  if (action === 'publish') Object.assign(body, {
    audience: 'public', text: 'synthetic', keywords: [], expiresAt: null, contact: false,
  });
  return { record: signPost({ ...body, ...fields }, privateKey) };
}

export function indexFixture() {
  const saved = new Map();
  const merges = [];
  const writes = [];
  return {
    merges, writes,
    progress(node, lane) {
      return saved.get(node + lane) ?? { epoch: null, after: 0 };
    },
    checkpoint(node, { lane, ...position }) {
      writes.push({ lane, after: position.after });
      saved.set(node + lane, position);
    },
    merge(value) { merges.push(value); },
  };
}

export function feed() {
  return {
    state: [], withdraw: [], calls: [], epoch: epoch(),
    changes(input) {
      this.calls.push(input);
      const { lane, after, limit } = input;
      const items = this[lane].slice(after, after + limit);
      const next = after + items.length;
      return { epoch: this.epoch, lane, items, next, more: next < this[lane].length };
    },
  };
}

export async function server(t, { portable = false } = {}) {
  const source = feed();
  const index = indexFixture();
  const infoPath = portable ? '/v11/info' : manifest;
  const changesPath = portable ? '/v11/changes' : '/v6/changes';
  const start = portable ? startPortable : startMesh;
  let signer = createOwner();
  const people = epoch();
  const f = {
    source, index, gets: 0, unexpected: 0, workers: [],
    rotate() { signer = createOwner(); },
    answer(input) { return source.changes(input); },
    info(lifetime = 300_000) {
      const now = Date.now();
      const card = signCard({
        v: 1, node: f.node, key: signer.owner, at: now, until: now + lifetime,
        epoch: people, mailKey: null, peer: null, neighbors: f.hints ?? [],
      }, signer.privateKey);
      if (portable) return { network: 'EnvoyWork', version: '116',
        node: f.node, portable: { version: 1, card } };
      return { network: 'EnvoyWork', version: '116', phase: 1, scope: 'local',
        node: f.node, mesh: { version: 1, card }, expiresAt: now + 300_000 };
    },
    start(options) {
      const worker = start({ index, origin: local, neighbors: [f.node], ...options });
      f.workers.push(worker);
      return worker;
    },
  };
  const site = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const chunks = [];
    for await (const data of req) chunks.push(data);
    let value;
    if (req.url === infoPath && req.method === 'GET' && !chunks.length) {
      f.gets++;
      value = f.describe ? f.describe(res) : f.info();
    } else if (req.url === changesPath && req.method === 'POST') {
      value = f.answer(JSON.parse(Buffer.concat(chunks).toString('utf8')), res);
    } else {
      f.unexpected++;
      res.writeHead(404).end();
      return;
    }
    if (value !== undefined) res.end(JSON.stringify(value));
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  f.node = 'http://127.0.0.1:' + site.address().port;
  t.after(async () => {
    await Promise.all(f.workers.map(w => w.stop()));
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  });
  return f;
}
