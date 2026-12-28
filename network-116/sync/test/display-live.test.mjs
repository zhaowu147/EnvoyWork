import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectMeshNode } from '../../assistant/connection/index.mjs';
import { verifyProof } from '../../core/display.mjs';
import { feedKey } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { observeWitness } from '../../transport/witness.mjs';
import { openStore } from '../../witness/store.mjs';
import { openDisplay } from '../display.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
async function endpoint() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return { port, node: 'http://127.0.0.1:' + port };
}

async function until(ready) {
  const end = performance.now() + 3500;
  while (!ready()) {
    assert.ok(performance.now() < end, 'local display did not converge');
    await sleep(10);
  }
}

test('real v9 witness, durable replica, mesh gateway and client return independently verifiable mixed pages',
  { timeout: 15_000 }, async () => {
    await using stack = new AsyncDisposableStack();
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ew-display-live-')));
    stack.defer(() => rmSync(folder, { recursive: true, force: true }));
    const privateDir = join(folder, 'w');
    mkdirSync(privateDir, { mode: 0o700 });
    const { port, node } = await endpoint();
    // Synthetic preconfirmed store. No attempted reads of the two original sites.
    const a = 'http://127.0.0.1:1';
    const b = 'http://127.0.0.1:2';
    const keyPath = join(privateDir, 'temporary.pem');
    const signing = generateKeyPairSync('ed25519').privateKey;
    writeFileSync(keyPath, signing.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const key = feedKey(signing);
    const path = join(privateDir, 'w.db');
    const w = openStore({ path, mode: 'create', node, a, b, feedKey: key });
    const pin = { node, pair: w.pair, stamp: w.stamp, key };
    const { owner, privateKey } = createOwner();
    const publish = id => signPost({
      action: 'publish', id, owner, pair: pin.pair, version: 1,
      text: 'synthetic', keywords: [], audience: 'public', expiresAt: null, contact: false,
    }, privateKey);
    const posts = ['a', 'b', 'c'].map(publish);
    try {
      for (const record of posts.slice(0, 2)) {
        const head = toHead(record);
        w.reconcile({ owner, pair: pin.pair, id: head.id }, 0, [head, head]);
      }
    } finally {
      w.close();
    }
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + privateDir, '--allow-fs-write=' + privateDir,
      'witness/server.mjs', '--db', path, '--mode', 'existing', '--origin', node, '--port', String(port),
      '--a', a, '--b', b, '--feed-key', keyPath, '--display-roots', 'on',
    ], { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(child, 'exit');
    stack.defer(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const first = await lines.next();
    assert.ok(!first.done && JSON.parse(first.value).stamp === pin.stamp);
    const withdrawal = signPost({ action: 'withdraw', owner, pair: pin.pair, id: 'b', version: 2 }, privateKey);
    await observeWitness({ node, stamp: pin.stamp }, toHead(withdrawal));

    const display = openDisplay({ path: join(folder, 'view.db'), mode: 'create', pin });
    stack.defer(() => display.close());
    const worker = display.start();
    stack.defer(() => worker.stop());
    await until(() => display.proof(posts[0]));
    const directory = openDirectory({ path: ':memory:' });
    stack.defer(() => directory.close());
    const index = openMeshIndex({ path: ':memory:' });
    stack.defer(() => index.close());
    for (const record of posts) index.merge({ record });
    const site = await endpoint();
    const server = createGateway({ directory, origin: site.node, mesh: { index, neighbors: [] }, display: display.proof });
    server.listen(site.port, '127.0.0.1');
    await once(server, 'listening');
    stack.defer(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));

    // Disconnect the source within the already-checked 30 s window. The three
    // client entry points below must not require any new witness request.
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    for (const route of ['/', '/agent/v1/SKILL.md', '/mcp']) {
      const client = await connectMeshNode(site.node + route);
      assert.equal(client.display, 1);
      const terms = { terms: ['synthetic'] };
      const people = { mode: 'people', must: [['synthetic']], owner, requestId: newPeopleRequest(client.meshEpoch) };
      for (const query of [terms, people]) {
        const old = await client.meshSearch(query);
        assert.ok(!Object.hasOwn(old, 'proofs') && old.records.length === 3);
        const page = await client.meshSearch({ ...query, display: 1 });
        assert.equal(page.proofs.length, 3);
        for (const [i, record] of page.records.entries()) {
          const proof = page.proofs[i];
          if (record.body.id === 'a') assert.equal(verifyProof(pin, record, proof).tip, 3);
          else if (record.body.id === 'b') assert.ok(proof === false);
          else assert.ok(proof === null);
        }
      }
    }
  });
