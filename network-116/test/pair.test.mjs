import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkSuccess, operate, privateSpace } from './actors.mjs';
import { exchange } from './clients.mjs';
import { openRelay } from './relay.mjs';
import { boot, database, isolatedRuntime } from './runtime.mjs';

const now = () => performance.timeOrigin + performance.now();
const kyoto = { text: '京都民宿', keywords: ['民泊運営'], audience: 'public', contact: false, expiresAt: null };
const osaka = { ...kyoto, text: '大阪民宿' };
const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];

async function observe(t, name, start, probe) {
  let attempts = 0;
  let passed = false;
  try {
    while (now() - start < 10_000) {
      attempts++;
      if (await probe()) {
        passed = true;
        return;
      }
      await delay(50);
    }
    assert.fail(name + ' timed out');
  } finally {
    t.diagnostic(name + ': ' + Math.round(now() - start) + ' ms, probes=' + attempts
      + ', success=' + Number(passed));
  }
}

async function write(kit, file, site, peer, path, action, draft, previous, create = false) {
  const response = await operate(kit, {
    entry: site.url + path, peer: peer.url, action, file, create, draft, id: previous?.id,
  }, () => true);
  const status = action === 'withdraw' ? 'withdrawn' : 'published';
  const version = previous ? previous.version + 1 : 1;
  const result = checkSuccess(response, status, site.url, version, previous);
  assert.equal(result.scope, 'local');
  assert.ok(Number.isFinite(response.sentAt));
  const { owner, id } = result;
  return { owner, id, version, key: { owner, id }, sentAt: response.sentAt };
}

async function search(kit, site, peer, path, text) {
  const { result, error } = await operate(kit, {
    entry: site.url + path, peer: peer.url, action: 'find', query: { terms: [text, '民泊運営'] },
  });
  assert.equal(error, undefined);
  assert.equal(result.node, site.url);
  assert.equal(result.scope, 'pair');
  return result;
}

async function verifyPublication(t, kit, api, sources, site, peer, path, post, draft) {
  const expected = {
    ...post.key, action: 'publish', version: post.version, pair: sources.local.pair, ...draft,
  };
  const previousSearches = peer.report().searches;
  const localSearches = site.report().searches;
  const name = post.label + ' v' + post.version;
  await Promise.all([
    observe(t, name + ' confirmed', post.sentAt, async () => {
      const state = await api.checkPair(sources, post.key);
      if (!state.confirmed) {
        assert.equal(state.record, null);
        return false;
      }
      assert.equal(state.status, 'active');
      assert.deepEqual(state.record.body, expected);
      return true;
    }),
    observe(t, name + ' found and verified', post.sentAt, async () => {
      // A fresh anonymous process receives only the trusted entry and query,
      // never the owner, id, existing history or the publisher's host file.
      const page = await search(kit, site, peer, path, draft.text);
      if (page.records.length === 0) return false;
      assert.equal(page.status, 'found');
      assert.equal(page.records.length, 1);
      assert.deepEqual(page.records[0].body, expected);
      return true;
    }),
  ]);
  assert.ok(site.report().searches > localSearches);
  assert.equal(peer.report().searches, previousSearches);
}

async function confirmedWithdrawal(api, sources, key) {
  const state = await api.checkPair(sources, key);
  if (!state.confirmed) {
    assert.equal(state.record, null);
    return false;
  }
  assert.equal(state.status, 'withdrawn');
  assert.equal(state.record.body.action, 'withdraw');
  return true;
}

// B accepted the withdrawal. Measure the independent index at A without
// making the search wait for the separate two-source confirmation probe.
async function observeWithdrawal(t, api, sources, key, start, label) {
  await Promise.all([
    observe(t, label + ' confirmed', start, () => confirmedWithdrawal(api, sources, key)),
    observe(t, label + ' removed from A', start, async () => {
      const page = await sources.local.search({ terms: ['民宿'] });
      assert.equal(page.cursor, null);
      return page.records.every(record => record.body.id !== key.id || record.body.owner !== key.owner);
    }),
  ]);
}

test('paired releases: original owner across two independent processes, loss and recovery', {
  timeout: 60_000,
}, async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const api = await import(pathToFileURL(join(kit.client, 'assistant/index.mjs')).href);
  const a = await openRelay(t);
  const b = await openRelay(t);
  const dbA = database(kit, 'left');
  const dbB = database(kit, 'right');
  const file = privateSpace(kit, 'owner');
  let stopA = await boot(t, kit, a, b, dbA);
  let stopB = await boot(t, kit, b, a, dbB);
  const allowPeer = async (peer, node) => peer === b.url && node === a.url;
  const sources = await api.connectPair(a.url + '/', { allowPeer });

  await t.test('no peer access without approval, no single-directory downgrade at any entry', async () => {
    for (const path of entries) {
      const before = b.report().entries;
      await assert.rejects(api.connectPair(a.url + path, { allowPeer: async () => false }));
      assert.equal(b.report().entries, before);
      await assert.rejects(api.connect(a.url + path));
      const channel = await api.connectPairNode(b.url + path);
      assert.equal(channel.peer, a.url);
      assert.equal(channel.pair, sources.local.pair);
    }
    const soloDb = database(kit, 'solo');
    const solo = await kit.start(t, soloDb);
    for (const path of entries) {
      await assert.rejects(api.connectPairNode(solo.url + path));
      assert.equal((await api.connect(solo.url + path)).node, solo.url);
    }
    const request = { lane: 'state', after: 0, limit: 1 };
    assert.deepEqual(await exchange(solo.url, '/v3/changes', { input: request, status: 404 }),
      { error: 'UNSUPPORTED' });
    await solo.stop();
    kit.rejectStart(soloDb, { extra: ['--origin', a.url, '--peer', b.url] });
  });

  // Start the first post from idle. The two peer requests already in flight
  // should wait for changes rather than continuously polling empty pages.
  await observe(t, 'both peers idle', now(), () => a.report().waiting && b.report().waiting);
  const idle = a.report();
  await delay(100);
  assert.equal(a.report().changes, idle.changes);
  const first = await write(kit, file, a, b, '/', 'publish', kyoto, null, true);
  first.label = 'A to B';
  await verifyPublication(t, kit, api, sources, b, a, '/agent/v1/SKILL.md', first, kyoto);
  assert.ok(a.report().wakes > idle.wakes);
  assert.equal(a.report().forwarded, 1);
  assert.equal(b.report().forwarded, 0);

  const second = await write(kit, file, b, a, '/mcp', 'edit', osaka, first);
  second.label = 'B to A edit';
  await verifyPublication(t, kit, api, sources, a, b, '/mcp', second, osaka);
  assert.equal((await search(kit, b, a, '/', kyoto.text)).status, 'empty');
  assert.equal(a.report().forwarded, 1);
  assert.equal(b.report().forwarded, 1);

  await stopA('SIGKILL');
  const offline = await api.checkPair(sources, first.key);
  assert.deepEqual(offline, { status: 'unverified', confirmed: false, record: null });
  const withdrawal = await write(kit, file, b, a, '/agent/v1/SKILL.md', 'withdraw', null, second);
  assert.deepEqual(await api.checkPair(sources, first.key),
    { status: 'withdrawn', confirmed: false, record: null });
  assert.equal(b.report().forwarded, 2);
  t.diagnostic('offline local withdrawal observed after ' + Math.round(now() - withdrawal.sentAt) + ' ms');

  // Only pause synchronization. The old index and both real read endpoints
  // must remain reachable for a new, history-free client to reject stale text.
  b.pauseChanges(true);
  stopA = await boot(t, kit, a, b, dbA);
  const stale = await sources.local.search({ terms: ['大阪'] });
  assert.equal(stale.records[0].body.version, 2);
  const fresh = await search(kit, a, b, '/', osaka.text);
  assert.equal(fresh.records.length, 0);
  assert.ok(['partial', 'unavailable'].includes(fresh.status));
  const restored = now();
  b.pauseChanges(false);
  await observeWithdrawal(t, api, sources, first.key, restored, 'reconnected withdrawal');

  // A second post separates normal online withdrawal time from outage recovery.
  const live = await write(kit, file, b, a, '/agent/v1/SKILL.md', 'publish', kyoto);
  live.label = 'B to A';
  assert.equal(live.owner, first.owner);
  assert.notEqual(live.id, first.id);
  await verifyPublication(t, kit, api, sources, a, b, '/', live, kyoto);
  const last = await write(kit, file, b, a, '/', 'withdraw', null, live);
  await observeWithdrawal(t, api, sources, live.key, last.sentAt, 'online withdrawal');

  // A new empty database at B must catch up from zero. A must also notice
  // B's new epoch when the previous checkpoint exceeds the new log length.
  await stopB();
  a.pauseChanges(true);
  stopB = await boot(t, kit, b, a, database(kit, 'new-right'));
  const rebuilt = await write(kit, file, b, a, '/mcp', 'publish', osaka);
  rebuilt.label = 'new B to A';
  const resumed = now();
  a.pauseChanges(false);
  await Promise.all([
    verifyPublication(t, kit, api, sources, a, b, '/', rebuilt, osaka),
    observe(t, 'fresh database recovers the original withdrawal', resumed,
      () => confirmedWithdrawal(api, sources, first.key)),
  ]);
  await Promise.all([stopA(), stopB()]);
  kit.rejectStart(dbA);
  const unrelated = await openRelay(t);
  kit.rejectStart(dbA, { extra: ['--origin', a.url, '--peer', unrelated.url] });
  assert.equal(unrelated.report().changes, 0);
});
