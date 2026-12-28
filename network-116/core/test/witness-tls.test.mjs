import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

function credentials(t) {
  const dir = mkdtempSync(join(tmpdir(), 'witness-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'openssl.cnf'), `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = localhost
[ext]
subjectAltName = IP:127.0.0.1
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', 'openssl.cnf', '-out', 'cert.pem', '-keyout', 'key.pem'],
  { cwd: dir, env: {}, stdio: 'ignore', timeout: 10000 });
  const ca = join(dir, 'cert.pem');
  return { ca, cert: readFileSync(ca), key: readFileSync(join(dir, 'key.pem')) };
}

// Only the isolated client process trusts the temporary certificate.
const client = `
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { createOwner, pairId } from '../index.mjs';
import { readWitness } from '../../transport/witness.mjs';

const pin = { node: 'https://127.0.0.1:' + process.env.PORT, stamp: randomBytes(16).toString('base64url') };
const key = { pair: pairId('https://127.0.0.2', 'https://127.0.0.3'), owner: createOwner().owner, id: 'one' };
const events = [];
channel('envoywork.witness').subscribe(({attempt, reused, tlsMs, retry, totalMs}) => {
  events.push({attempt, reused, tlsMs, retry, totalMs});
});
const results = [];
for (let i = 0; i < Number(process.env.COUNT); i++) {
  try {
    results.push((await readWitness(pin, key)) === null);
  } catch (error) {
    results.push(error.code === 'UNAVAILABLE' ? false : 'unexpected');
  }
}
process.stdout.write(JSON.stringify({events, results}));
`;

async function exercise(t, { ca, cert, key }, { stall = false, trust = true, count = 1 } = {}) {
  const nonces = new Set();
  const tls = https.createServer({ cert, key }, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { nonce, stamp } = JSON.parse(body);
    nonces.add(nonce);
    res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ nonce, stamp, head: null }));
  });
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (++connections === 1 && stall) socket.resume(); // Discard the first ClientHello.
    else tls.emit('connection', socket);
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { PORT: String(server.address().port), COUNT: String(count) };
  if (trust) env.NODE_EXTRA_CA_CERTS = ca;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', client],
    { cwd: import.meta.dirname, env, timeout: 8000, killSignal: 'SIGKILL' });
  return { ...JSON.parse(stdout), connections, requests: nonces.size };
}

test('witness TLS on isolated loopback', async t => {
  const fixture = credentials(t);
  await t.test('cold handshake then reuse with distinct challenges', async t => {
    const { results, events, connections, requests } = await exercise(t, fixture, { count: 2 });
    assert.deepEqual(results, [true, true]);
    assert.equal(connections, 1);
    assert.equal(requests, 2);
    assert.deepEqual(events.map(e => e.reused), [false, true]);
    assert.ok(Number.isFinite(events[0].tlsMs));
    assert.equal(events[1].tlsMs, null);
  });
  await t.test('stalled handshake recovers on a fresh socket within one check', async t => {
    const { results, events, connections, requests } = await exercise(t, fixture, { stall: true });
    assert.deepEqual(results, [true]);
    assert.equal(connections, 2);
    assert.equal(requests, 1);
    assert.deepEqual(events.map(e => e.attempt), [1, 2]);
    assert.equal(events[0].retry, 'start');
    assert.equal(events[0].tlsMs, null);
    assert.ok(events[0].totalMs >= 1500 && events[0].totalMs < 2400);
    assert.equal(events[1].reused, false);
    assert.ok(Number.isFinite(events[1].tlsMs));
    assert.ok(events[1].totalMs <= 2800);
  });
  await t.test('untrusted certificate stops before HTTP without fallback', async t => {
    const { results, events, connections, requests } = await exercise(t, fixture, { trust: false });
    assert.deepEqual(results, [false]);
    assert.equal(connections, 1);
    assert.equal(requests, 0);
    assert.deepEqual(events.map(e => e.retry), ['none']);
  });
});
