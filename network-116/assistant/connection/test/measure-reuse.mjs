// Optional, test-process-only TLS measurement. The one-day loopback
// certificate follows the fixture in 部署-116/G4/tls/front.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { openMeshIndex } from '../../../directory/mesh.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { connectMeshNode } from '../index.mjs';

const handshakeDelayMs = 80;
const count = 8;

function certificate(cwd) {
  writeFileSync(join(cwd, 'local.cnf'), `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = localhost
[ext]
subjectAltName = IP:127.0.0.1
`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', 'local.cnf', '-out', 'cert', '-keyout', 'key',
  ], { cwd, env: {}, timeout: 8000, stdio: 'ignore' });
  return { cert: readFileSync(join(cwd, 'cert')), key: readFileSync(join(cwd, 'key')) };
}

const skillPath = '/agent/v1/SKILL.md';
const manifestPath = '/.well-known/envoywork.json';

function recordsFor(pair) {
  const { owner, privateKey } = createOwner();
  function sign(i, version, action = 'publish') {
    const key = { pair, owner, id: 'sample' + i, version, action };
    const body = action === 'withdraw' ? key : {
      ...key, text: 'test', audience: 'public', keywords: [], contact: false, expiresAt: null,
    };
    return signPost(body, privateKey);
  }
  return {
    records: Array.from({ length: count }, (_, i) => sign(i, 1)),
    edit: sign(0, 2), withdrawal: sign(0, 3, 'withdraw'),
  };
}

async function original(identity, folder, name) {
  let gateway;
  let directory;
  let index;
  const stats = { handshakes: 0, requests: [], close: false, loseReceipt: false };
  const sockets = new Set();
  const secure = tls.createServer(identity, stream => {
    stats.handshakes++;
    if (!gateway) return stream.destroy();
    gateway.emit('connection', stream);
  });
  // Delay accepting the initial handshake only. Do not delay each read.
  const front = net.createServer(socket => {
    sockets.add(socket);
    const timer = setTimeout(() => secure.emit('connection', socket), handshakeDelayMs);
    socket.once('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  const node = 'https://127.0.0.1:' + front.address().port;

  function start(peer, records) {
    const pair = pairId(node, peer);
    const existing = !records;
    directory = openDirectory({ path: join(folder, name + '-data'), pair, existing });
    index = openMeshIndex({ path: join(folder, name + '-mesh'), existing });
    if (records) for (const record of records) directory.submit(record);
    gateway = createGateway({ origin: node, peer, directory, mesh: { index, neighbors: [] } });
    gateway.prependListener('request', (req, res) => {
      stats.requests.push({ path: req.url, socket: req.socket });
      if (stats.close) res.setHeader('Connection', 'close');
      // Lose the acknowledgement after the real gateway has processed the write.
      if (stats.loseReceipt && req.url === '/v1/submit') res.end = () => res.destroy();
    });
  }

  function stop() {
    for (const socket of sockets) socket.destroy();
    gateway?.close();
    directory?.close();
    index?.close();
    gateway = directory = index = undefined;
  }

  function close() {
    front.close();
    stop();
  }
  return { node, start, stop, close, stats };
}

async function verifyRead(channel, record) {
  const { owner, id, action } = record.body;
  const reply = await channel.read({ owner, id });
  assert.ok(reply.status === (action === 'withdraw' ? 'withdrawn' : 'active')
    && reply.record?.signature === record.signature);
}

async function trial(site, records, entry, close = false) {
  const { stats } = site;
  stats.close = close;
  const before = stats.handshakes;
  const offset = stats.requests.length;
  const start = performance.now();
  const channel = await connectMeshNode(site.node + entry);
  const opened = performance.now();
  const initial = stats.handshakes;
  const opening = entry === '/' ? ['/'] : [skillPath, manifestPath];
  const stream = stats.requests[offset].socket;
  for (const record of records) await verifyRead(channel, record);
  const end = performance.now();
  const calls = stats.requests.slice(offset);
  const paths = [...opening, ...records.map(() => '/v1/read')];
  assert.ok(calls.length === paths.length && calls.every((call, i) => call.path === paths[i]));
  assert.equal(new Set(calls.map(c => c.socket)).size, close ? calls.length : 1);
  assert.equal(stats.handshakes - before, close ? calls.length : 1);
  assert.equal(stats.handshakes - initial, close ? records.length : 0);
  return {
    channel, stream,
    result: {
      requests: calls.length, handshakesWithEntry: stats.handshakes - before,
      firstReadReused: calls[opening.length].socket === stream,
      handshakes: stats.handshakes - initial, reads: records.length,
      elapsedMs: Math.round(end - opened), withEntryMs: Math.round(end - start),
    },
  };
}

async function writes(site, channel, stream, edit, withdrawal) {
  const { stats } = site;
  const offset = stats.requests.length;
  const before = stats.handshakes;
  stats.loseReceipt = true;
  await assert.rejects(channel.submit(edit), { code: 'UNAVAILABLE' });
  stats.loseReceipt = false;
  await verifyRead(channel, edit);
  await channel.submit(withdrawal);
  await verifyRead(channel, withdrawal);
  const calls = stats.requests.slice(offset);
  assert.equal(calls.length, 4);
  assert.equal(calls.filter(c => c.path === '/v1/submit').length, 2);
  assert.ok(calls[1].socket === stream && calls[3].socket === stream);
  assert.equal(new Set([stream, calls[0].socket, calls[2].socket]).size, 3);
  assert.equal(stats.handshakes - before, 2);
  return { submissions: 2, separateHandshakes: 2, lostReceipt: 1, verifiedReads: 2, automaticReplays: 0 };
}

async function measure() {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'ew-read-'));
  const identity = certificate(temp.path);
  using cleanup = new DisposableStack();
  const a = await original(identity, temp.path, 'a');
  cleanup.defer(a.close);
  const b = await original(identity, temp.path, 'b');
  cleanup.defer(b.close);
  const { records, edit, withdrawal } = recordsFor(pairId(a.node, b.node));
  a.start(b.node, records);
  b.start(a.node, records);
  tls.setDefaultCACertificates([]);
  await assert.rejects(connectMeshNode(a.node), { code: 'UNAVAILABLE' });
  tls.setDefaultCACertificates([identity.cert]);
  const closed = await trial(a, records, '/', true);
  const closedSkill = await trial(b, records, skillPath, true);
  const root = await trial(a, records, '/');
  const skill = await trial(b, records, skillPath);
  a.stop();
  b.stop();
  a.start(b.node);
  b.start(a.node);
  const restored = await Promise.all([trial(a, records, '/'), trial(b, records, '/')]);
  for (const [i, previous] of [root, skill].entries()) {
    assert.ok(previous.channel.card.body.key === restored[i].channel.card.body.key);
    assert.ok(previous.stream !== restored[i].stream);
  }
  const write = await writes(a, restored[0].channel, restored[0].stream, edit, withdrawal);
  return {
    untrustedRejected: true, handshakeDelayMs,
    closed: closed.result, closedSkill: closedSkill.result, reused: root.result, skill: skill.result,
    reopened: restored.map(t => t.result), write,
  };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await measure()));
  } catch {
    console.log(JSON.stringify({ passed: false }));
    process.exitCode = 1;
  }
}
