import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { count, enter, matches, ready } from './queries.mjs';

function unavailable(result) {
  assert.ok(['unavailable', 'partial'].includes(result.status));
  assert.equal(result.records.length, 0);
  assert.equal(result.evidence.length, 0);
}

export async function mixedWrites(report, [old, next], [a, b]) {
  const fromOld = await old.api.connectPair(a.url + '/agent/v1/SKILL.md', {
    allowPeer: node => node === b.url,
  });
  const fromNew = await next.api.connectPair(b.url + '/mcp', { allowPeer: node => node === a.url });
  const { owner, privateKey } = next.core.createOwner();
  const key = { owner, id: randomUUID() };
  const post = {
    ...key, pair: fromOld.local.pair, action: 'publish', version: 1, audience: 'public',
    text: randomUUID(), keywords: [], contact: false, expiresAt: Date.now() + 3600_000,
  };
  report.mixedWrites = 0;
  for (const body of [
    post, { ...post, version: 2, text: randomUUID() },
    { ...key, pair: post.pair, action: 'withdraw', version: 3 },
  ]) {
    const edit = body.version === 2;
    const writer = edit ? fromOld : fromNew;
    const signed = (edit ? old : next).core.signPost(body, privateKey);
    const receipt = await writer.local.submit(signed);
    const removal = body.action === 'withdraw';
    assert.equal(receipt.status, removal ? 'withdrawn' : 'stored');
    const reader = edit ? next : old;
    const deadline = performance.now() + 8000;
    for (;;) {
      const reply = await reader.api.checkPair(edit ? fromNew : fromOld, key);
      if (reply.confirmed && same(reply.record, signed)) {
        assert.equal(reply.status, removal ? 'withdrawn' : 'active');
        break;
      }
      assert.ok(performance.now() < deadline);
      await delay(100);
    }
    report.mixedWrites++;
  }
}

// A separate index can disappear without losing either member of the original pair.
export async function switchEntry(report, kits, sites, index, data) {
  const [a] = sites;
  await index.start(kits[1], { neighbor: a });
  await ready(kits[1], index, data);
  const all = [...sites, index];
  const readers = [];
  for (const kit of kits) {
    const network = await enter(kit.api, all, index.url, [a.url]);
    assert.equal(network.node, index.url);
    matches(await network.find(data.query), data.posts);
    readers.push(network);
  }
  await index.stop();
  report.switches = 0;
  for (const reader of readers) {
    const { result, calls } = await count(all, data.keys, () => reader.find(data.query));
    unavailable(result);
    assert.deepEqual(calls, [[], [], ['meshSearch']]);
    await reader.refresh();
    assert.equal(reader.node, a.url);
    matches(await reader.find(data.query), data.posts);
    report.switches++;
  }
}

export async function partition(report, kits, sites, data, identity) {
  const [a, b] = sites;
  const [original, candidate] = kits;
  const readers = [];
  for (const kit of kits) {
    const reader = await enter(kit.api, sites, b.url);
    matches(await reader.find(data.query), data.posts);
    readers.push(reader);
  }
  // Disconnect even a change request already waiting for new writes.
  for (const site of sites) site.isolate(true);
  const editor = await candidate.api.connectPairNode(a.url + '/mcp');
  const remover = await original.api.connectPairNode(a.url);
  assert.equal((await editor.submit(data.edit)).status, 'stored');
  assert.equal((await remover.submit(data.removal)).status, 'withdrawn');
  const current = [data.edit, ...data.posts.slice(2)];
  await ready(candidate, a, data, current);
  const stale = await ready(candidate, b, data);
  const before = await stale.readBatch({ keys: data.keys });
  assert.ok(same(before.items.map(item => item.record), data.posts));
  report.diverged = 0;
  for (const reader of readers) {
    const result = await reader.find(data.query);
    assert.equal(result.status, 'partial');
    assert.ok(same(result.records, data.posts.slice(2)));
    report.diverged++;
  }

  await a.stop();
  report.offline = 0;
  for (const reader of readers) {
    unavailable(await reader.find(data.query));
    report.offline++;
  }
  // B is still serving all five old originals. Test a new reader with no history.
  const fresh = await enter(candidate.api, sites, b.url);
  unavailable(await fresh.find(data.query));
  report.offline++;
  for (const site of sites) site.isolate(false);
  await a.start(candidate, { peer: b, batch: true });
  const restarted = await ready(candidate, a, data, current);
  assert.ok(restarted.card.body.key === identity);
  await ready(candidate, b, data, current);
  report.recovered = 0;
  for (const [i, reader] of readers.entries()) {
    await reader.refresh();
    matches(await reader.find(data.query), current);
    const sources = await reader.select();
    for (const [index, record] of [data.edit, data.removal].entries()) {
      const reply = await kits[i].api.checkPair(sources, data.keys[index]);
      assert.equal(reply.status, index ? 'withdrawn' : 'active');
      assert.ok(reply.confirmed && same(reply.record, record));
    }
    report.recovered++;
  }
  return current;
}

export async function mixedTiming(report, kits, sites, data) {
  const readers = await Promise.all(kits.map(kit => enter(kit.api, sites, sites[0].url)));
  const timings = readers.map(() => []);
  const runs = 8;
  report.timing = { runs, attempted: 0, failed: 0, skipped: runs * readers.length };
  for (let round = 0; round < runs; round++) {
    const results = await Promise.allSettled(readers.map(async (reader, i) => {
      report.timing.attempted++;
      report.timing.skipped--;
      const started = performance.now();
      const result = await reader.find(data.query);
      const ms = performance.now() - started;
      matches(result, data.posts);
      timings[i].push(ms);
    }));
    report.timing.failed += results.filter(result => result.status === 'rejected').length;
    assert.equal(report.timing.failed, 0);
    await delay(60);
  }
  for (const [i, values] of timings.entries()) {
    values.sort((a, b) => a - b);
    const ms = p => Number(values[Math.ceil(p * values.length) - 1].toFixed(2));
    report.timing[i ? 'candidate' : 'original'] = { p50ms: ms(0.5), p95ms: ms(0.95) };
  }
}
