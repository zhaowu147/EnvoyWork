// Small independent local observation. The two groups have distinct indexes,
// no shared storage and no transfer of search terms from one to the other.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startSync } from '../../../sync/index.mjs';
import { startMesh } from '../../../mesh/index.mjs';
import { checkPair, connectMeshNode, connectPair, createPublisher, joinNetwork, openHost } from '../../index.mjs';
import { sites } from './sites.mjs';

const report = {
  planned: 48, started: 0, complete: 0, partial: 0, refused: 0, failed: 0, timeouts: 0,
  searchFirst: 0, searchSecond: 0, postFirst: 0, postSecond: 0, verified: 0,
  searches: 0, submissions: 0, aliasesSelected: 0, skipped: 0, elapsedMs: 0,
};

async function publish(root, label, channel, text) {
  const host = openHost({ path: join(root, label), create: true });
  try {
    const publisher = createPublisher({ channel, host, confirm: async preview => preview.action === 'publish' });
    const post = await publisher.publish({ text, keywords: [], audience: 'public', contact: false, expiresAt: null });
    assert.equal(post.status, 'published');
    return { owner: post.owner, id: post.id };
  } finally {
    host.close();
  }
}

async function waitFor(check) {
  const deadline = performance.now() + 10_000;
  do {
    if (await check()) return;
    await delay(100);
  } while (performance.now() < deadline);
  report.timeouts++;
  throw new Error('TIMEOUT');
}

async function prepare(root, local, remote, label) {
  const pair = await connectPair(local.node, { allowPeer: node => node === remote.node });
  const index = await connectMeshNode(local.node);
  const term = randomUUID();
  const key = await publish(root, label, pair.local, term);
  await waitFor(async () => {
    const state = await checkPair(pair, key);
    if (!state.confirmed) return false;
    const page = await index.meshSearch({ terms: [term] });
    return page.records.length === 1 && page.records[0].signature === state.record.signature;
  });
  return { pair, term, key };
}

async function measure() {
  assert.equal(process.argv.length, 2);
  using temp = mkdtempDisposableSync(join(tmpdir(), 'ew-weights-'));
  const root = realpathSync(temp.path);
  await using cleanup = new AsyncDisposableStack();
  const graph = await sites({ after: fn => cleanup.defer(fn) }, [
    { peer: 1, mail: true }, { peer: 0, mail: true },
    { peer: 3, mail: true }, { peer: 2, mail: true },
  ]);
  const [a, b, c, d] = graph;
  for (const site of graph) {
    const { node: origin, directory, index } = site;
    const peer = graph[site.peer].node;
    const sync = startSync({ directory, origin, peer });
    cleanup.defer(() => sync.stop());
    const mesh = startMesh({ directory, index, origin, peer, neighbors: [] });
    cleanup.defer(() => mesh.stop());
  }
  const groups = await Promise.all([prepare(root, a, b, 'first'), prepare(root, c, d, 'second')]);
  const counts = field => graph.reduce((n, site) => n + site[field], 0);
  const searches = counts('searches');
  const submissions = counts('submissions');
  const allowed = new Set(graph.map(site => site.node));
  const weights = (first, second) => [
    { node: a.node, weight: first }, { node: b.node, weight: first },
    { node: c.node, weight: second },
  ];
  const routing = { search: weights(1, 3), groups: weights(3, 1) };
  const issued = [];
  const started = performance.now();
  let network;
  try {
    for (let i = 0; i < report.planned; i++) {
      if (performance.now() - started > 30_000) break;
      report.started++;
      if (network) await network.refresh();
      else network = await joinNetwork(a.node, { allowNode: node => allowed.has(node), routing });
      const node = network.node;
      const search = node === a.node ? 0 : 1;
      assert.ok(node === a.node || node === c.node);
      if (search === 0) report.searchFirst++;
      else report.searchSecond++;
      const { term, key } = groups[search];
      const page = await network.find({ must: [[term]] });
      if (page.status === 'partial') { report.partial++; continue; }
      if (page.status === 'capacity') { report.refused++; continue; }
      assert.ok(page.status === 'found' && page.records.length === 1);
      const { body } = page.records[0];
      assert.ok(body.owner === key.owner && body.id === key.id);
      const selected = await network.select({ mail: true });
      const target = selected.local.node;
      assert.ok(network.node === node && (target === a.node || target === c.node));
      const group = target === a.node ? 0 : 1;
      if (group === 0) report.postFirst++;
      else report.postSecond++;
      const posted = await publish(root, 'actor-' + i, selected.local, randomUUID());
      issued.push({ group, posted });
      report.complete++;
    }
    // Wait only for propagation; never retry the submit. Check every signed
    // original on both members of its actual publishing group.
    await waitFor(async () => {
      while (report.verified < issued.length) {
        const { group, posted } = issued[report.verified];
        const state = await checkPair(groups[group].pair, posted);
        if (!state.confirmed || state.status !== 'active') return false;
        report.verified++;
      }
      return true;
    });
  } finally {
    report.elapsedMs = Math.ceil(performance.now() - started);
    report.searches = counts('searches') - searches;
    report.submissions = counts('submissions') - submissions;
    report.aliasesSelected = b.searches + d.searches + b.submissions + d.submissions;
  }
  assert.equal(report.complete, report.planned);
  assert.equal(report.searches, report.complete);
  assert.equal(report.submissions, report.complete);
  assert.equal(report.aliasesSelected, 0);
  assert.equal(report.verified, report.complete);
}

try {
  await measure();
} catch {
  report.failed++;
  process.exitCode = 1;
} finally {
  report.skipped = report.planned - report.started;
  console.log(JSON.stringify(report));
}
