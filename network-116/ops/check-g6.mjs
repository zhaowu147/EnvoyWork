// Explicit compatibility run on two operator-supplied temporary copies.
// No path default and no old state. Match the verification before extraction
// in interop/offline/sites.mjs, using the deterministic pre-G7 archives.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { load, service } from '../interop/offline/sites.mjs';
import { openRelay } from '../test/relay.mjs';
import { isolatedRuntime } from '../test/runtime.mjs';
import { previous as stagePrevious } from './test/previous.mjs';

const frozen = {
  server: 'f929c0e57cba7a4127c941dd095ec53821d2eeab2fd80203898b19e61ed0c33e',
  assistant: '182e0fcba0feafd14649c10e53bef8a6f187876fecb05fa4e9974c4f74cbd470',
};

async function checkClient(folder, origin, record) {
  const { connectMeshNode } = await load(folder, 'assistant/index.mjs');
  for (const entry of ['/', '/agent/v1/SKILL.md', '/mcp']) {
    const channel = await connectMeshNode(origin + entry);
    assert.equal(channel.display, undefined);
    const query = { terms: ['sample'] };
    const deadline = performance.now() + 5000;
    let page = await channel.meshSearch(query);
    while (page.records[0]?.signature !== record.signature && performance.now() < deadline) {
      await delay(100);
      page = await channel.meshSearch(query);
    }
    assert.deepEqual(Object.keys(page).sort(), ['cursor', 'records', 'scope']);
    assert.ok(page.scope === 'local' && page.cursor === null && page.records.length === 1
      && page.records[0].signature === record.signature);
  }
}

test('pinned G6 assistant on opt-in G7 mesh and G7 assistant on G6 mesh', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const { server: oldServer, assistant: oldClient } = stagePrevious(kit.root, 'g6', frozen);
  await using services = new AsyncDisposableStack();
  const previous = await service(services, kit.root, 'legacy', AbortSignal.timeout(25000));
  const index = await openRelay(t);
  const unavailable = await openRelay(t);
  await previous.start(oldServer, { peer: { node: index.url } });
  const { pairId, createOwner, signPost } = await load(kit.client, 'core/index.mjs');
  const pair = pairId(index.url, previous.node);
  const site = await kit.start(t, join(kit.state, 'site'),
    '--origin', index.url, '--peer', previous.node, '--mesh', join(kit.state, 'index'),
    '--display-db', join(kit.state, 'subscription'), '--display-node', unavailable.url, '--display-pair', pair,
    '--display-stamp', randomBytes(16).toString('base64url'), '--display-key', createOwner().owner);
  index.routeTo(site.url);
  const { connectMeshNode } = await load(kit.client, 'assistant/index.mjs');
  assert.equal((await connectMeshNode(index.url)).display, 1);
  const { owner, privateKey } = createOwner();
  const publish = version => signPost({
    action: 'publish', owner, pair, id: 'entry', version, text: 'sample ' + version,
    keywords: [], audience: 'public', contact: false, expiresAt: null,
  }, privateKey);
  const initial = publish(1);
  const edited = publish(2);
  const fresh = await connectMeshNode(previous.node);
  assert.equal((await fresh.submit(initial)).status, 'stored');
  await checkClient(oldClient, index.url, initial);
  const legacy = await load(oldClient, 'assistant/index.mjs');
  const prior = await legacy.connectMeshNode(index.url);
  assert.equal((await prior.submit(edited)).status, 'stored');
  await checkClient(kit.client, previous.node, edited);
  await site.stop();
});
