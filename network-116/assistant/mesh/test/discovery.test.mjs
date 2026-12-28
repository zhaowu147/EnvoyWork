import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createSite } from '../../../gateway/site.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, query, sites, unavailable } from './sites.mjs';

test('three silent TCP branches do not block three healthy hops or the final reciprocal peer', async t => {
  const all = await sites(t, [
    { neighbors: [1, 2] }, {}, { neighbors: [3, 4] }, {},
    { neighbors: [5, 6] }, {}, { peer: 7, mail: true }, { peer: 6, mail: true },
  ]);
  const [entry, slowA, , slowB, , slowC, a, b] = all;
  const started = performance.now();
  let open = 0;
  let blockedAtArrival = 0;
  let reached = 0;
  for (const site of [slowA, slowB, slowC]) {
    // Accept a real HTTP request and keep the socket open, sending no bytes
    // until the independent client's own connection deadline ends it.
    site.server.removeAllListeners('request');
    site.server.on('request', req => {
      open++;
      req.socket.once('close', () => { open--; });
    });
  }
  b.server.once('request', () => {
    blockedAtArrival = open;
    reached = performance.now() - started;
  });
  const network = await joinNetwork(entry.node, permitted);
  const elapsed = performance.now() - started;
  assert.equal(blockedAtArrival, 3);
  assert.ok(network.node === entry.node);
  const group = await network.select({ mail: true });
  assert.ok(group.local.node === a.node && group.remote.node === b.node);
  assert.ok(elapsed < 12_500);
  assert.equal(all.reduce((sum, site) => sum + site.searches, 0), 0);
  t.diagnostic('healthy peer reached in ' + Math.round(reached) +
    ' ms while all three silent sockets were open, join settled in ' + Math.round(elapsed) + ' ms');
});

test('a fast independent alternative cannot outrank the permitted, healthy first entry', async t => {
  const [first, alternative] = await sites(t, [{}, {}]);
  const arrivals = [];
  first.server.once('request', () => arrivals.push(1));
  alternative.server.once('request', () => arrivals.push(2));
  const network = await joinNetwork(first.node, {
    alternatives: [alternative.node],
    async allowNode(node) {
      if (node === first.node) await delay(100);
      return true;
    },
  });
  assert.deepEqual(arrivals, [2, 1]);
  assert.ok(network.node === first.node);
});

test('only 32 unique origins are probed, even when signed hints cycle and fan out', async t => {
  const tree = Array.from({ length: 35 }, (_, i) => ({
    neighbors: [i * 3 + 1, i * 3 + 2, i * 3 + 3, 0].filter(n => n !== i && n < 35),
  }));
  const all = await sites(t, tree);
  const network = await joinNetwork(all[0].node, permitted);
  assert.ok(network.node === all[0].node);
  assert.equal(all.filter(site => site.requests === 1).length, 32);
  assert.equal(all.reduce((sum, site) => sum + site.requests, 0), 32);
});

test('expired credentials require a fresh signed card before another search', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [first] = await sites(t, [{}]);
  const network = await joinNetwork(first.node, permitted);
  t.mock.timers.tick(300_001);
  assert.equal((await network.find(query)).status, 'unavailable');
  assert.equal(first.searches, 0);
  await network.refresh();
  assert.equal((await network.find(query)).status, 'empty');
  assert.equal(first.searches, 1);
  await first.stop();
  await assert.rejects(network.refresh(), unavailable);
});

test('a redirect, expired signed card or modified neighbor list cannot trigger a follow-up visit', async t => {
  const [first, next] = await sites(t, [{}, {}]);
  const cardSite = createSite(first.node, [], undefined, undefined, undefined,
    { index: first.index, neighbors: [next.node] });
  const { info } = cardSite();
  let body;
  first.server.removeAllListeners('request');
  first.server.on('request', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (body === null) {
      res.writeHead(302, { location: next.node + '/' }).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    }
  });
  const expired = structuredClone(info);
  const past = Date.now() - 10_000;
  expired.mesh.card = first.index.signCard({ ...info.mesh.card.body, at: past - 5000, until: past });
  const changed = structuredClone(info);
  changed.mesh.card.body.neighbors.push('http://127.0.0.1:1');
  const restricted = { allowNode: node => node === first.node || node === next.node };
  for (body of [null, expired, changed]) {
    await assert.rejects(joinNetwork(first.node, restricted), unavailable);
  }
  assert.equal(next.requests, 0);
  body = info;
  await joinNetwork(first.node, restricted);
  assert.equal(next.requests, 1);
});

test('a one-way group declaration and a single mailbox cannot satisfy two-party selection', async t => {
  const [entry, a, b] = await sites(t, [
    { peer: 1, mail: true }, { peer: 2, mail: true }, { peer: 1 },
  ]);
  const network = await joinNetwork(entry.node, permitted);
  await assert.rejects(network.select({ mail: true }), unavailable);
  const selection = await network.select();
  assert.ok(selection.local.node === a.node && selection.remote.node === b.node);
});
