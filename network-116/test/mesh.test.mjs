import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { delivered, participant, session, stored } from './mail-session.mjs';
import { meshNetwork } from './mesh-network.mjs';
import { isolatedRuntime } from './runtime.mjs';

async function eventually(label, probe) {
  const start = performance.now();
  while (performance.now() - start < 10_000) {
    if (await probe()) return Math.ceil(performance.now() - start);
    await delay(60);
  }
  assert.fail(label + ' timed out');
}

test('a new reader discovers an offline publisher via two indexes and uses only the original mailboxes', {
  timeout: 45_000,
}, async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const options = { ...session(), subject: '京都民宿翻译' + randomUUID().slice(0, 8) };
  await using lab = await meshNetwork(t, kit, { mail: true, privateText: options.marker });
  const [a, b, c, d] = lab.sites;
  options.origins = lab.origins;

  let recipient = await participant(t, kit, options, 'recipient', a.url + '/mcp', true);
  const posted = await recipient('publish', { grant: true });
  assert.equal(posted.status, 'published');
  await recipient('close');

  // This new process gets a policy and a phrase, no post ID or group.
  // It must locate and verify the post before opening its own host files.
  const sender = await participant(t, kit, { ...options, searchFirst: true },
    'sender', d.url + '/agent/v1/SKILL.md', true);
  const started = performance.now();
  const ask = await sender('ask', { grant: true });
  stored(ask, 2);
  recipient = await participant(t, kit, options, 'recipient', a.url + '/', false);
  delivered(await recipient('receive'), ask, 'ask');
  const answered = performance.now();
  const reply = await recipient('accept', { thread: ask.thread, grant: true });
  stored(reply, 2);
  delivered(await sender('receive'), reply, 'accept');
  t.diagnostic('ask including recipient restart ' + Math.ceil(answered - started)
    + ' ms, reply ' + Math.ceil(performance.now() - answered) + ' ms');
  await recipient('close');
  await sender('close');

  assert.ok(d.report().meshSearches > 0);
  for (const site of [a, b, c]) assert.equal(site.report().meshSearches, 0);
  for (const site of lab.sites) {
    assert.equal(site.report().searches, 0);
    assert.equal(site.mail().leaks, 0);
  }
  for (const origin of [a, b]) {
    assert.ok(origin.report().reads > 0);
    assert.equal(origin.mail().put, 2);
  }
  for (const index of [c, d]) {
    assert.equal(index.mail().put, 0);
    assert.equal(index.mail().reserve, 0);
  }
});

test('isolated indexes retain old evidence offline, recover and change entry without replaying queries', {
  timeout: 60_000,
}, async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const load = folder => import(pathToFileURL(join(kit.client, folder, 'index.mjs')));
  const api = await load('assistant');
  const { createOwner, signPost } = await load('core');
  await using lab = await meshNetwork(t, kit);
  const [a, b, bridge, entry] = lab.sites;
  const allowNode = async origin => lab.origins.includes(origin);
  const before = entry.report().entries;
  await assert.rejects(api.joinNetwork(entry.url, { allowNode: async () => false }), { code: 'UNAVAILABLE' });
  assert.equal(entry.report().entries, before);
  const reader = await api.joinNetwork(entry.url + '/mcp', { allowNode });
  assert.ok(reader.node === entry.url);
  await assert.rejects(reader.select({ mail: true }), { code: 'UNAVAILABLE' });
  const pair = await reader.select();
  assert.ok(pair.local.node === a.url && pair.remote.node === b.url);
  const index = await api.connectMeshNode(entry.url);
  const standalone = await api.connect(entry.url);
  const { owner, privateKey } = createOwner();
  const key = { owner, id: randomUUID() };
  const publish = (version, text, group = {}) => signPost({
    ...key, ...group, version, text, action: 'publish', keywords: [],
    contact: false, audience: 'public', expiresAt: null,
  }, privateKey);

  const solo = publish(1, '独立条目');
  const group = { pair: pair.local.pair };
  const original = publish(1, '京都民宿', group);
  const revised = publish(2, '大阪民宿', group);
  await standalone.submit(solo);
  await pair.local.submit(original);
  const lookup = term => reader.lookup({ terms: [term] });
  const raw = async term => (await index.meshSearch({ terms: [term] })).records;
  await eventually('first verified result', async () => {
    const page = await lookup('京都');
    assert.equal(page.coverage, 'local');
    assert.equal(page.scope, 'mesh');
    return page.status === 'found' && page.records[0]?.signature === original.signature;
  });
  assert.ok((await standalone.search({ terms: ['独立条目'] })).records[0]?.signature === solo.signature);
  assert.equal((await standalone.search({ terms: ['京都'] })).records.length, 0);
  assert.equal((await raw('独立条目')).length, 0);
  assert.ok(a.report().meshChanges > 0 && bridge.report().meshChanges > 0);

  await bridge.stop();
  await pair.remote.submit(revised);
  await eventually('original pair edited', async () => {
    const result = await api.checkPair(pair, key);
    return result.confirmed && result.record.signature === revised.signature;
  });
  assert.ok((await raw('京都'))[0]?.signature === original.signature);
  const stale = await lookup('京都');
  assert.equal(stale.records.length, 0);
  assert.ok(['partial', 'unavailable'].includes(stale.status));
  await assert.rejects(reader.resolve(original));
  const isolated = await api.joinNetwork(entry.url, { allowNode });
  assert.equal((await isolated.lookup({ terms: ['京都'] })).records.length, 0);
  await assert.rejects(isolated.select(), { code: 'UNAVAILABLE' });

  await bridge.start();
  const recovery = await eventually('resumed bridge', async () =>
    (await lookup('大阪')).records[0]?.signature === revised.signature);
  t.diagnostic('bridge catch-up after restart ' + recovery + ' ms');
  await b.stop();
  assert.ok((await raw('大阪'))[0]?.signature === revised.signature);
  const offline = await lookup('大阪');
  assert.equal(offline.records.length, 0);
  assert.ok(['partial', 'unavailable'].includes(offline.status));
  await assert.rejects(reader.resolve(revised));
  await b.start();
  await reader.refresh();
  const restored = await reader.resolve(revised);
  const withdrawal = signPost({ ...key, ...group, action: 'withdraw', version: 3 }, privateKey);
  await restored.local.submit(withdrawal);
  await eventually('withdrawal propagated', async () => (await raw('民宿')).length === 0);
  assert.equal((await lookup('大阪')).records.length, 0);

  await entry.stop();
  const counts = () => lab.sites.map(site => site.report().meshSearches);
  const previous = counts();
  await reader.refresh();
  assert.ok(reader.node === bridge.url);
  assert.deepEqual(counts(), previous);
  await Promise.all([bridge.stop(), a.stop(), b.stop()]);
  await assert.rejects(reader.refresh(), { code: 'UNAVAILABLE' });
  assert.ok(reader.node === null);
  assert.deepEqual(counts(), previous);
});
