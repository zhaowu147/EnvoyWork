import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectMeshNode } from '../../assistant/connection/index.mjs';
import { verifyProof } from '../../core/display.mjs';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { createGateway } from '../../gateway/index.mjs';
import { openFeedSigner } from '../../witness/feed-http.mjs';
import { openStore } from '../../witness/store.mjs';
import { openDisplays } from '../display.mjs';

const origin = port => 'http://127.0.0.1:' + port;

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function stop(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function witness(stack, folder, n) {
  const path = join(folder, 'w' + n);
  const pem = path + '.pem';
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(pem, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const signer = openFeedSigner(pem, path);
  const server = createServer();
  const node = origin(await listen(server));
  stack.defer(() => stop(server));
  const store = openStore({
    path, mode: 'create', node, a: origin(n), b: origin(n + 1),
    feedKey: signer.key, displayRoots: true,
  });
  stack.defer(() => store.close());
  server.on('request', async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v9/feed') throw new Error();
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      const result = signer.respond(store, JSON.parse(body), true);
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch {
      res.destroy();
    }
  });
  const pin = { node, pair: store.pair, stamp: store.stamp, key: signer.key };
  return { pin, store };
}

test('two live subscriptions keep veto, proof and unknown distinct for identical author and id',
  { timeout: 12_000 }, async () => {
    await using stack = new AsyncDisposableStack();
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ew-multi-')));
    stack.defer(() => rmSync(folder, { recursive: true, force: true }));
    await using sources = new AsyncDisposableStack();
    const left = await witness(sources, folder, 1);
    const right = await witness(sources, folder, 3);
    const { owner, privateKey } = createOwner();
    const id = 'same';
    const pairs = [left.pin.pair, right.pin.pair, pairId(origin(5), origin(6))];
    const posts = pairs.map(pair => signPost({
      action: 'publish', owner, id, pair, version: 1, text: 'synthetic',
      keywords: [], audience: 'public', expiresAt: null, contact: false,
    }, privateKey));
    for (const [i, { store }] of [left, right].entries()) {
      const head = toHead(posts[i]);
      store.reconcile({ owner, id, pair: store.pair }, 0, [head, head]);
    }
    // W knows first. The public index deliberately still contains all three old originals.
    left.store.observe(toHead(signPost({
      action: 'withdraw', owner, id, pair: left.pin.pair, version: 2,
    }, privateKey)));

    const groups = [left, right].map(({ pin }, i) => ({
      pin, path: join(folder, 'view' + i), mode: 'create',
    }));
    {
      await using active = new AsyncDisposableStack();
      const display = openDisplays(groups);
      active.defer(() => display.close());
      const worker = display.start();
      active.defer(() => worker.stop());
      const deadline = performance.now() + 4500;
      while (display.proof(posts[0]) !== false || !display.proof(posts[1])) {
        assert.ok(performance.now() < deadline, 'subscriptions did not converge');
        await delay(10);
      }
      await sources.disposeAsync();
      const directory = openDirectory({ path: ':memory:' });
      active.defer(() => directory.close());
      const index = openMeshIndex({ path: ':memory:' });
      active.defer(() => index.close());
      for (const record of posts) index.merge({ record });
      const reservation = createServer();
      const port = await listen(reservation);
      await stop(reservation);
      const server = createGateway({
        directory, origin: origin(port), mesh: { index, neighbors: [] }, display: display.proof,
      });
      await listen(server, port);
      active.defer(() => stop(server));
      for (const route of ['/', '/mcp']) {
        const client = await connectMeshNode(origin(port) + route);
        const people = { mode: 'people', owner, must: [['synthetic']], requestId: newPeopleRequest(client.meshEpoch) };
        for (const query of [{ terms: ['synthetic'] }, people]) {
          const page = await client.meshSearch({ ...query, display: 1 });
          assert.equal(page.records.length, 3);
          assert.equal(page.proofs.length, 3);
          for (const [i, pair] of pairs.entries()) {
            const j = page.records.findIndex(record => record.body.pair === pair);
            assert.ok(j >= 0);
            const proof = page.proofs[j];
            if (i === 0) assert.ok(proof === false);
            if (i === 1) assert.equal(verifyProof(right.pin, posts[i], proof).tip, 1);
            if (i === 2) assert.ok(proof === null);
          }
        }
      }
    }

    const reopened = openDisplays(groups.toReversed().map(group => ({ ...group, mode: 'existing' })));
    stack.defer(() => reopened.close());
    assert.ok(reopened.proof(posts[0]) === false);
    assert.ok(reopened.proof(posts[1]) === null);
    assert.ok(reopened.proof(posts[2]) === null);
  });
