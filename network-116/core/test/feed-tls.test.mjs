import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as createProxy } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { signFeed } from '../feed.mjs';
import { createOwner, pairId } from '../index.mjs';

// As in witness-tls.test.mjs, only the isolated reader can trust the test
// certificate. It covers the loopback IP but deliberately not 'localhost'.
function certificate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'openssl.cnf'), `[req]
prompt=no
distinguished_name=dn
x509_extensions=ext
[dn]
CN=witness.invalid
[ext]
subjectAltName=IP:127.0.0.1,DNS:witness.invalid
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', 'openssl.cnf', '-out', 'cert.pem', '-keyout', 'key.pem'],
  { cwd: dir, env: {}, stdio: 'ignore', timeout: 10000 });
  const ca = join(dir, 'cert.pem');
  return { ca, cert: readFileSync(ca), key: readFileSync(join(dir, 'key.pem')) };
}

const client = `
import { readFeed } from '../../transport/feed.mjs';
try {
  const body = await readFeed(JSON.parse(process.env.PIN), { mode: 'delta', base: 0, after: 0 });
  process.stdout.write(body.tip === 0 ? 'ok' : 'unexpected');
} catch (error) {
  process.stdout.write(error.code === 'UNAVAILABLE' ? 'refused' : 'unexpected');
}
`;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  return server.address().port;
}

test('feed connects directly, checking both TLS trust and the configured hostname before POST', async t => {
  const { ca, cert, key } = certificate(t);
  const { owner, privateKey } = createOwner();
  let proxies = 0;
  let posts = 0;
  let connections = 0;
  const proxy = createProxy(socket => {
    proxies++;
    socket.destroy();
  });
  const route = 'http://127.0.0.1:' + await listen(t, proxy);
  const server = createServer({ cert, key }, async (req, res) => {
    posts++;
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const page = { tip: 0, base: 0, next: 0, more: false, reset: false, items: [] };
      const signed = signFeed(pin, privateKey, JSON.parse(body), page, Date.now());
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signed));
    } catch {
      res.destroy();
    }
  });
  server.on('connection', () => { connections++; });
  const port = await listen(t, server);
  const pin = {
    node: 'https://127.0.0.1:' + port, pair: pairId('https://a.invalid', 'https://b.invalid'),
    stamp: randomBytes(16).toString('base64url'), key: owner,
  };
  async function attempt(node, trust) {
    const env = { HTTPS_PROXY: route, NO_PROXY: '', PIN: JSON.stringify({ ...pin, node }) };
    if (trust) env.NODE_EXTRA_CA_CERTS = ca;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--use-env-proxy', '--input-type=module', '-e', client],
      { cwd: import.meta.dirname, env, timeout: 8000, killSignal: 'SIGKILL' });
    return stdout;
  }
  assert.equal(await attempt(pin.node, false), 'refused');
  assert.equal(await attempt('https://localhost:' + port, true), 'refused');
  assert.equal(posts, 0);
  assert.equal(await attempt(pin.node, true), 'ok');
  assert.equal(posts, 1);
  assert.equal(connections, 3);
  assert.equal(proxies, 0);
});
