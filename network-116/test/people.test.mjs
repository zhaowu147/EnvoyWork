import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkSuccess, operate, privateSpace } from './actors.mjs';
import { openRelay } from './relay.mjs';
import { boot, database, isolatedRuntime } from './runtime.mjs';

const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];
const query = { must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']] };
const background = '京都经营民泊，中日双语';
const from = (root, path) => import(pathToFileURL(join(root, path)).href);

async function find(kit, entry, query, peer) {
  const { result, error } = await operate(kit, { action: 'people', entry, peer, query });
  assert.equal(error, undefined);
  assert.equal(result.node, new URL(entry).origin);
  assert.equal(result.scope, peer ? 'pair' : 'local');
  assert.equal(result.records.length, result.evidence.length);
  return result;
}

test('an independent reader sees one representative, explicit preference and a fair A–G round', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const api = await from(kit.client, 'assistant/index.mjs');
  const { createOwner, signPost } = await from(kit.client, 'core/index.mjs');
  const server = await kit.start(t, database(kit, 'people'));
  const local = await api.connect(server.url);
  async function publish(identity, id, text, keywords = []) {
    const record = signPost({
      action: 'publish', owner: identity.owner, id, version: 1, text, keywords,
      audience: 'public', expiresAt: null, contact: false,
    }, identity.privateKey);
    assert.equal((await local.submit(record)).status, 'stored');
  }

  const top = createOwner();
  await publish(top, 'z', background);
  for (const id of ['b', 'a']) await publish(top, id, background + '，做过入住指南');
  const tied = new Map();
  for (let i = 0; i < 6; i++) {
    const identity = createOwner();
    tied.set(identity.owner, identity);
    await publish(identity, 'work', background + '，从业' + i + '年', ['入住指南']);
  }
  const ad = createOwner();
  await publish(ad, 'ad', '广告', ['中日双语', '民宿', '入住指南']);
  const split = createOwner();
  await publish(split, 'one', '京都民宿');
  await publish(split, 'two', '中日双语');

  const seen = new Set();
  let first;
  for (const path of entries) {
    const page = await find(kit, server.url + path, { ...query, limit: 3 });
    assert.equal(page.status, 'partial');
    assert.ok(page.requestId.startsWith(local.peopleEpoch + '.') && page.cursor);
    assert.deepEqual(page.evidence.map(e => e.rank), [11, 2, 2]);
    assert.deepEqual(page.evidence[1].preferText, []);
    assert.deepEqual(page.evidence[1].preferKeywords, [0]);
    const [best, ...rest] = page.records;
    assert.equal(best.body.owner, top.owner);
    assert.equal(best.body.id, 'a');
    for (const { body } of rest) {
      assert.ok(tied.has(body.owner) && !seen.has(body.owner));
      seen.add(body.owner);
    }
    if (!first) {
      first = page;
      const expanded = await find(kit, server.url + '/mcp', { ...query, owner: top.owner });
      assert.equal(expanded.status, 'found');
      assert.deepEqual(expanded.records.map(r => r.body.id), ['a', 'b', 'z']);
    }
  }
  assert.equal(seen.size, 6);

  const finder = api.createPeopleFinder({ local });
  const walk = { ...query, limit: 3, requestId: first.requestId };
  const second = await finder.find({ ...walk, cursor: first.cursor });
  const last = await finder.find({ ...walk, cursor: second.cursor });
  assert.equal(last.status, 'found');
  assert.equal(last.cursor, null);
  const all = [...first.records, ...second.records, ...last.records];
  assert.equal(all.length, 8);
  assert.deepEqual(new Set(all.map(r => r.body.owner)), new Set([top.owner, ...tied.keys(), ad.owner]));
  assert.equal(all.at(-1).body.owner, ad.owner);
  assert.equal(last.evidence.at(-1).rank, 0);
  assert.deepEqual(last.evidence.at(-1).mustKeywords, [0, 1]);

  // Four of six peers fit alongside A. The next independent page must
  // finish the old round before filling its two free slots from the new one.
  const wide = async () => (await finder.find({ ...query, limit: 5 })).records.slice(1).map(r => r.body.owner);
  const left = await wide();
  const right = await wide();
  assert.equal(new Set(left).size, 4);
  assert.equal(new Set(right).size, 4);
  assert.deepEqual(new Set([...left, ...right.slice(0, 2)]), new Set(tied.keys()));

  const id = api.newPeopleRequest(local.peopleEpoch);
  const input = { mode: 'people', requestId: id, ...query, limit: 3 };
  const before = await local.search(input);
  const victim = before.records[1].body;
  const withdrawal = signPost({
    action: 'withdraw', owner: victim.owner, id: victim.id, version: 2,
  }, tied.get(victim.owner).privateKey);
  assert.equal((await local.submit(withdrawal)).status, 'withdrawn');
  const retry = await local.search(input);
  assert.equal(retry.records.length, 3);
  assert.deepEqual(retry.records.filter(r => r.body.owner === victim.owner), []);
  for (const survivor of [before.records[0], before.records[2]]) {
    assert.ok(retry.records.some(record => record.signature === survivor.signature));
  }
  await assert.rejects(local.search({ ...input, limit: 2 }), { code: 'INVALID_INPUT' });
  await assert.rejects(local.search({ ...input, terms: ['京都'] }), { code: 'INVALID_INPUT' });
  await server.stop();
});

test('a paired reader only searches its entry and rejects an indexed but superseded post', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const api = await from(kit.client, 'assistant/index.mjs');
  const a = await openRelay(t);
  const b = await openRelay(t);
  // A may serve B's pulls. Hold the reverse direction from the outset so
  // no long poll can accidentally deliver B's later withdrawal to A.
  b.pauseChanges(true);
  const stopA = await boot(t, kit, a, b, database(kit, 'left'));
  const stopB = await boot(t, kit, b, a, database(kit, 'right'));
  const local = await api.connectPairNode(a.url);
  const remote = await api.connectPairNode(b.url + '/mcp');
  assert.notEqual(local.peopleEpoch, remote.peopleEpoch);
  const file = privateSpace(kit, 'owner');
  const draft = { text: background, keywords: ['入住指南'], audience: 'public', contact: false, expiresAt: null };
  const published = await operate(kit, {
    action: 'publish', file, create: true, entry: a.url, peer: b.url, draft,
  }, () => true);
  const first = checkSuccess(published, 'published', a.url, 1);
  const key = { owner: first.owner, id: first.id };

  async function expectStatus(channel, status) {
    const until = performance.now() + 10_000;
    while ((await channel.read(key)).status !== status) {
      if (performance.now() >= until) assert.fail('paired record did not converge');
      await delay(75);
    }
  }
  await expectStatus(remote, 'active');
  const before = a.report();
  const entryReads = b.report().reads;
  const found = await find(kit, b.url + '/agent/v1/SKILL.md', query, a.url);
  assert.equal(found.status, 'found');
  assert.equal(found.records.length, 1);
  assert.equal(found.records[0].body.owner, first.owner);
  assert.equal(found.evidence[0].rank, 2);
  assert.deepEqual(found.evidence[0].preferKeywords, [0]);
  assert.equal(a.report().searches, before.searches);
  assert.equal(a.report().reads, before.reads + 1);
  assert.equal(b.report().searches, 1);
  assert.equal(b.report().reads, entryReads + 1);
  await assert.rejects(local.search({
    ...query, mode: 'people', requestId: found.requestId,
  }), { code: 'INVALID_INPUT' });

  // The replacement still matches every group. A fresh reader must not
  // borrow the replacement text to validate an earlier search position.
  const edit = await operate(kit, {
    action: 'edit', file, entry: b.url, peer: a.url, id: first.id,
    draft: { ...draft, text: background + '，有入住指南经验' },
  }, () => true);
  const edited = checkSuccess(edit, 'published', b.url, 2, first);
  const mismatch = await find(kit, a.url, query, b.url);
  assert.ok(['partial', 'unavailable'].includes(mismatch.status));
  assert.deepEqual(mismatch.records, []);
  const response = await operate(kit, {
    action: 'withdraw', file, entry: b.url + '/mcp', peer: a.url, id: first.id,
  }, () => true);
  checkSuccess(response, 'withdrawn', b.url, 3, edited);
  const stale = await local.search({
    ...query, mode: 'people', requestId: api.newPeopleRequest(local.peopleEpoch),
  });
  assert.equal(stale.records[0].body.id, first.id);
  const rejected = await find(kit, a.url + '/mcp', query, b.url);
  assert.ok(['partial', 'unavailable'].includes(rejected.status));
  assert.deepEqual(rejected.records, []);
  assert.equal(b.report().searches, 1);
  b.pauseChanges(false);
  await expectStatus(local, 'withdrawn');
  assert.equal((await find(kit, a.url, query, b.url)).status, 'empty');
  await Promise.all([stopA(), stopB()]);
});

test('a directory without people capability keeps post search, with no fallback for people', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const api = await from(kit.client, 'assistant/index.mjs');
  const { createGateway } = await from(kit.root, 'server/gateway/index.mjs');
  const { openDirectory } = await from(kit.root, 'server/directory/index.mjs');
  const directory = openDirectory({ path: database(kit, 'old-interface') });
  t.after(() => directory.close());
  // Present only the three original directory methods to the actual gateway.
  let searches = 0;
  const server = createGateway({ directory: {
    submit: directory.submit, read: directory.read,
    search(input) {
      searches++;
      return directory.search(input);
    },
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  for (const path of entries) {
    const local = await api.connect(url + path);
    assert.equal(local.peopleEpoch, undefined);
    const previous = searches;
    const result = await api.createPeopleFinder({ local }).find(query);
    assert.equal(result.status, 'unsupported');
    assert.equal(searches, previous);
    const page = await local.search({ terms: ['京都'] });
    assert.deepEqual(page, { scope: 'local', records: [], cursor: null });
    assert.equal(searches, previous + 1);
  }
});
