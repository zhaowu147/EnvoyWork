import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { prepareActivity } from './activity.mjs';

export const readersPerGroup = 12;

async function untilReady(check, deadline, signal) {
  for (;;) {
    signal.throwIfAborted();
    if (await check()) return;
    assert.ok(performance.now() < deadline);
    await delay(200, undefined, { signal });
  }
}

async function preparePair(sites, catalog, api) {
  const [local, remote] = await Promise.all(sites.map(site => api.connectMeshNode(site.origin)));
  assert.ok(local.peer === remote.node && remote.peer === local.node && local.pair === remote.pair);
  assert.ok(local.readBatch && remote.readBatch && local.mailKey && remote.mailKey);
  assert.ok(local.card.body.key !== remote.card.body.key && local.mailKey !== remote.mailKey);
  if (!catalog.preloaded) {
    for (const record of catalog.originals.values()) {
      assert.equal((await local.submit(record)).status, 'stored');
    }
  }
  return { local, remote };
}

async function checkReplication(sites, catalogs, pairs, config, api, signal) {
  const deadline = performance.now() + (config.posts > 10 ? 180_000 : 12_000);
  for (const [group, catalog] of catalogs.entries()) {
    const samples = [...catalog.originals.values()];
    const tail = samples.at(-1);
    // Only a setup marker is queried on every participating index. Measured
    // searches are assigned once to one specific entry, even when refused.
    for (const [i, pair] of pairs.entries()) {
      if (!config.indexShare && i !== group) continue;
      const metrics = sites[i * 2].metrics;
      await untilReady(async () => {
        const result = await pair.local.meshSearch({ terms: [catalog.probes[i]] });
        metrics.setupSearches = (metrics.setupSearches ?? 0) + 1;
        if (!result.records.length) return false;
        assert.ok(result.records.length === 1 && same(result.records[0], tail));
        return true;
      }, deadline, signal);
    }
    for (const record of new Set([tail, ...samples.slice(0, 10)])) {
      const { owner, id } = record.body;
      await untilReady(async () => {
        const result = await api.checkPair(pairs[group], { owner, id });
        if (!result.confirmed) return false;
        assert.ok(same(result.record, record));
        return true;
      }, deadline, signal);
    }
  }
}

export async function prepareClients(root, sites, catalogs, stack, api, config, signal) {
  const pairs = [];
  for (const [i, catalog] of catalogs.entries()) {
    signal.throwIfAborted();
    pairs.push(await preparePair(sites.slice(i * 2, i * 2 + 2), catalog, api));
  }
  await checkReplication(sites, catalogs, pairs, config, api, signal);
  const clients = [];
  for (const [i, { local, remote }] of pairs.entries()) {
    const folder = join(root, 'clients-' + i);
    mkdirSync(folder, { mode: 0o700 });
    const cycle = await prepareActivity({ root: folder, local, remote, stack, api });
    const allowed = config.indexShare ? sites.map(site => site.origin) : [local.node, remote.node];
    const readers = [];
    for (let k = 0; k < readersPerGroup; k++) {
      signal.throwIfAborted();
      const network = await api.joinNetwork(local.node, { allowNode: node => allowed.includes(node) });
      assert.equal(network.node, local.node);
      const selected = await network.select({ mail: true });
      assert.ok(selected.local.node === local.node && selected.remote.node === remote.node
        && selected.local.readBatch && selected.remote.readBatch
        && selected.local.card.body.key === local.card.body.key
        && selected.remote.card.body.key === remote.card.body.key);
      readers.push(network);
    }
    clients.push({ ...catalogs[i], readers, cycle, node: local.node });
  }
  return clients;
}

export function category(sequence) {
  const slot = sequence % 10;
  if (!slot) return 'first';
  if (slot === 5) return 'next';
  return slot === 3 || slot === 8 ? 'other' : 'hot';
}

// Bind the next page to the original client, cursor, search word and request.
// Never substitute a fresh query if that page was refused or is not ready.
export function queryFor(group, sequence, previous, entry = group, block = 0) {
  const kind = category(sequence);
  if (kind === 'next' && !previous) return null;
  const index = kind === 'next' ? sequence - 5 : sequence;
  const reader = entry.readers[index % readersPerGroup];
  const words = group.blocks?.[previous?.block ?? block] ?? group.words;
  const word = words[kind] ?? words.all;
  const input = { must: [[word]], limit: 5 };
  if (previous) Object.assign(input, { requestId: previous.requestId, cursor: previous.cursor });
  return async () => {
    const reply = await reader.find(input);
    assert.ok(reply.scope === 'mesh' && reply.coverage === 'local' && reply.node === entry.node);
    const owners = new Set();
    for (const record of reply.records) {
      const { owner, text } = record.body;
      assert.ok(same(record, group.originals.get(owner)) && text.includes(word)
        && !owners.has(owner) && !previous?.owners.has(owner));
      owners.add(owner);
    }
    assert.ok(owners.size <= 5 && reply.evidence.length === owners.size);
    if (previous) assert.equal(reply.requestId, previous.requestId);
    const full = owners.size === 5 && !reply.incomplete && !reply.code
      && (kind === 'first' ? reply.status === 'partial' && Boolean(reply.cursor)
        : reply.status === 'found' && reply.cursor === null);
    const limited = reply.status === 'capacity' || reply.code === 'CAPACITY';
    const status = full ? 'complete' : owners.size ? 'partial' : limited ? 'capacity' : 'other';
    const cursor = full && kind === 'first'
      ? { requestId: reply.requestId, cursor: reply.cursor, owners, block } : null;
    return { status, records: owners.size, cursor, limited, empty: reply.status === 'empty' };
  };
}
