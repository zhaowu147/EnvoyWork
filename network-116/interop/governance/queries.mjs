import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';

const routes = ['/', '/agent/v1/SKILL.md', '/mcp'];
const key = ({ body: { owner, id } }) => ({ owner, id });
const sameSet = (list, expected) => list.length === expected.length
  && expected.every(record => list.some(item => same(item, record)));

export function sample(core, { url }, peer, index) {
  const pair = core.pairId(url, peer.url);
  const marker = randomUUID();
  const words = ['茶室', '庭院', '旅馆', '地图'];
  const owners = Array.from({ length: 5 }, () => core.createOwner());
  const posts = owners.map(({ owner, privateKey }, i) => core.signPost({
    action: 'publish', owner, id: randomUUID(), version: 1, pair,
    audience: 'public', expiresAt: Date.now() + 3600_000, contact: false,
    text: [marker, ...words.slice(i)].join(' '), keywords: [],
  }, privateKey));
  const edit = core.signPost({ ...posts[0].body, version: 2, text: posts[0].body.text + ' 改版' },
    owners[0].privateKey);
  const removal = core.signPost({ action: 'withdraw', ...key(posts[1]), pair, version: 2 },
    owners[1].privateKey);
  const foreign = index && core.signPost({ ...posts[0].body, pair: core.pairId(url, index.url) },
    owners[0].privateKey);
  return {
    marker, posts, edit, removal, foreign, keys: posts.map(key),
    query: { must: [[marker]], prefer: words.map(word => [word]), limit: 5 },
  };
}

export function enter(api, sites, entry, alternatives = []) {
  const allowed = new Set(sites.map(site => site.url));
  return api.joinNetwork(entry, { alternatives, allowNode: node => allowed.has(node) });
}

export async function ready(kit, site, data, expected = data.posts) {
  const channel = await kit.api.connectMeshNode(site.url);
  assert.equal(channel.node, site.url);
  assert.equal(typeof channel.readBatch === 'function', !kit.old && site.batch);
  const deadline = performance.now() + 10_000;
  do {
    const page = await channel.meshSearch({ terms: [data.marker] });
    if (sameSet(page.records, expected)) return channel;
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail('INDEX_TIMEOUT');
}

// Count requests at the relay, including unexpected handshakes or retries.
// Convert keys to in-memory ordinal numbers immediately. No request tracing on disk.
export async function count(sites, keys, run) {
  const calls = sites.map(() => []);
  sites.forEach((site, index) => {
    site.observe = ({ name, arguments: args }) => {
      const ordinal = input => keys.findIndex(item => same(input, item));
      if (name === 'read') calls[index].push([ordinal(args)]);
      else if (name === 'readBatch' && Array.isArray(args?.keys) && Object.keys(args).length === 1) {
        calls[index].push(args.keys.map(ordinal));
      } else calls[index].push(name ?? 'unexpected');
    };
  });
  try {
    const result = await run();
    return { calls, result };
  } finally {
    for (const site of sites) site.observe = undefined;
  }
}

export function checkCalls(calls, mesh, batch, size = 5) {
  const indices = Array.from({ length: size }, (_, i) => i);
  const reads = batch ? [indices] : indices.map(i => [i]);
  assert.deepEqual(calls[0], [mesh ? 'meshSearch' : 'search', ...reads]);
  assert.deepEqual(calls[1], reads);
  return calls[0].length + calls[1].length;
}

export function matches(result, posts) {
  assert.equal(result.status, 'found');
  assert.ok(same(result.records, posts) && result.evidence.length === posts.length);
  assert.equal(result.cursor, null);
}

export async function matrix(report, kits, sites, data) {
  const [site, peer] = sites;
  const previous = new Map();
  for (const kit of kits) {
    const { api } = kit;
    const batch = !kit.old && site.batch && peer.batch;
    for (const route of routes) {
      const entry = site.url + route;
      const pair = await api.connectPair(entry, { allowPeer: node => node === peer.url });
      for (const [i, channel] of [pair.local, pair.remote].entries()) {
        assert.equal(typeof channel.readBatch === 'function', !kit.old && sites[i].batch);
      }
      const network = await enter(api, sites, entry);
      assert.equal(network.node, site.url);
      for (const mesh of [false, true]) {
        const reader = mesh ? network : api.createPeopleFinder(pair);
        const reference = previous.get(mesh);
        const query = reference ? { ...data.query, requestId: reference.requestId } : data.query;
        const { result, calls } = await count(sites, data.keys, () => reader.find(query));
        matches(result, data.posts);
        assert.equal(result.node, site.url);
        assert.equal(result.scope, mesh ? 'mesh' : 'pair');
        if (reference) {
          assert.ok(result.requestId === reference.requestId && same(result.evidence, reference.evidence));
        } else previous.set(mesh, result);
        const requests = checkCalls(calls, mesh, batch, data.keys.length);
        if (data.keys.length === 5) {
          report[batch ? 'batchQueries' : 'singleQueries']++;
          report[batch ? 'batchRequests' : 'singleRequests'] = requests;
        } else {
          report.afterDisableRequests = requests;
        }
      }
      report.entries++;
    }
  }
}
