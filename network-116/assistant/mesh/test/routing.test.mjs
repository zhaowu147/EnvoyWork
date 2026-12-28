import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChat, createPublisher, joinNetwork, openHost, openPostbox } from '../../index.mjs';
import { checkPair } from '../../pair/index.mjs';
import { permitted, post, query, sites, terms, unavailable } from './sites.mjs';

const invalid = { code: 'INVALID_INPUT' };
const route = (site, weight = 1) => ({ node: site.node, weight });
const graph = [
  { peer: 1, neighbors: [1, 2, 3], mail: true }, { peer: 0, neighbors: [2], mail: true },
  { peer: 3, neighbors: [0], mail: true }, { peer: 2, neighbors: [0, 1, 2], mail: true },
];

test('invalid policy data fails before permission or network access', async t => {
  const [a] = await sites(t, [{}]);
  let called = 0;
  const allowNode = () => { called++; return true; };
  const malformed = [
    null, undefined, [], { extra: [] }, { groups: null }, { search: [route(a), route(a)] },
    { search: [{ ...route(a), extra: false }] }, { search: [{ node: a.node + '/', weight: 1 }] },
    { search: [{ node: a.node, get weight() { called++; return 1; } }] },
    { groups: Array.from({ length: 9 }, (_, i) => ({ node: 'http://127.0.0.1:' + (4000 + i), weight: 1 })) },
    ...[-1, 0.5, 1001, '1', true, NaN, Infinity].map(weight => ({ groups: [route(a, weight)] })),
  ];
  for (const routing of malformed) await assert.rejects(joinNetwork(a.node, { allowNode, routing }), invalid);
  assert.equal(called + a.requests, 0);
});

test('both endpoint aliases and repeated introductions get one group weight, independently per purpose', async t => {
  const [a, b, c, d] = await sites(t, graph);
  const routing = {
    search: [route(a), route(b), route(c, 3), route(d, 3)],
    groups: [route(d, 3), route(c, 3), route(b), route(a)],
  };
  // Cover every possible ticket exactly. The separate measurement uses the
  // actual random sampler. No alternate randomness API in the client.
  let ticket = 0;
  const draws = [];
  t.mock.method(crypto, 'randomInt', n => { draws.push(n); return ticket; });
  const network = await joinNetwork(b.node, { ...permitted, routing });
  const totals = [0, 0];
  for (ticket = 0; ticket < 4; ticket++) {
    if (ticket) await network.refresh();
    const expected = ticket < 1 ? a : c;
    assert.ok(network.node === expected.node);
    const chosen = await network.select({ mail: true });
    assert.ok(chosen.local.node === (ticket < 3 ? d : b).node);
    assert.ok(network.node === expected.node);
    totals[0] += Number(network.node === a.node);
    totals[1] += Number(chosen.local.node === d.node);
  }
  assert.deepEqual(totals, [1, 3]);
  assert.deepEqual(draws, Array(8).fill(4));
  assert.equal([a, b, c, d].reduce((n, site) => n + site.searches + site.submissions, 0), 0);
});

test('a read-only host can use listed indexes but cannot select unlisted referrals for new work', async t => {
  const [a, b, c, d] = await sites(t, graph);
  const routing = { search: [route(c)] };
  const network = await joinNetwork(a.node, { ...permitted, routing });
  routing.search[0].weight = 0;
  routing.groups = [route(d)];
  const count = () => [a, b, c, d].reduce((n, site) => n + site.requests, 0);
  const before = count();
  await assert.rejects(network.select(), unavailable);
  await assert.rejects(network.select({ mail: true }), unavailable);
  assert.equal(count(), before);
  await network.refresh();
  assert.ok(network.node === c.node);
  assert.equal((await network.find(query)).status, 'empty');
  assert.equal((await network.lookup(terms)).status, 'empty');
  assert.equal(c.searches, 2);
  assert.equal(a.searches + b.searches + d.searches, 0);
  await assert.rejects(network.select(), unavailable);
  await assert.rejects(network.refresh({ routing: null }), invalid);
  assert.ok(network.node === c.node);
});

test('a zero alias pauses the whole group, including when only the other endpoint is available', async t => {
  const [a, b, c, d] = await sites(t, graph);
  const routing = {
    search: [route(a, 1000), route(b, 0)],
    groups: [route(b, 1000), route(a, 0), route(d, 0)],
  };
  const network = await joinNetwork(a.node, { ...permitted, routing });
  assert.equal(network.node, null);
  await assert.rejects(network.select(), unavailable);
  await assert.rejects(network.find(query), unavailable);
  await assert.rejects(network.lookup(terms), unavailable);
  await b.stop();
  await network.refresh();
  assert.equal(network.node, null);
  await network.refresh({ routing: { groups: [route(d)] } });
  assert.equal(network.node, null);
  assert.ok((await network.select()).local.node === d.node);
  assert.equal(a.searches + b.searches + c.searches + d.searches, 0);
});

test('an in-flight refresh cannot silently lose or merge a host policy replacement', async t => {
  const [a, b, c] = await sites(t, graph);
  const network = await joinNetwork(a.node, {
    ...permitted, routing: { search: [route(a)], groups: [route(b)] },
  });
  const routing = { search: [route(c)] };
  const changing = network.refresh({ routing });
  routing.search[0].node = a.node;
  assert.ok(network.node === a.node);
  await assert.rejects(network.refresh({ routing: {} }), { code: 'CONFLICT' });
  await Promise.all([changing, network.refresh()]);
  assert.ok(network.node === c.node);
  await assert.rejects(network.select(), unavailable);
  assert.equal(a.searches + b.searches + c.searches, 0);
});

test('positive hints still require host permission, reciprocal membership and both mailboxes', async t => {
  const [root, a, b, c, d] = await sites(t, [
    {}, { peer: 2, mail: true }, { peer: 1 }, { peer: 4, mail: true }, { peer: 3, mail: true },
  ]);
  const routing = { search: [route(c)], groups: [route(c), route(a)] };
  const network = await joinNetwork(root.node, {
    allowNode: node => node !== c.node, routing,
  });
  assert.equal(network.node, null);
  assert.equal(c.requests + d.requests, 0);
  assert.ok((await network.select()).local.node === a.node);
  await assert.rejects(network.select({ mail: true }), unavailable);
  assert.equal(c.requests, 0);
  assert.ok(b.requests > 0);
});

test('lookup, same-page retries and continuations never move their words to another audience', async t => {
  const [a, b, c, d] = await sites(t, graph);
  for (let i = 0; i < 3; i++) {
    const record = post(a);
    a.directory.submit(record);
    b.directory.merge({ record });
    a.index.merge({ record });
    c.index.merge({ record });
  }
  const network = await joinNetwork(d.node, {
    ...permitted, routing: { search: [route(a)], groups: [route(c)] },
  });
  const input = { ...query, limit: 1 };
  const first = await network.find(input);
  const posts = await network.lookup({ ...terms, limit: 1 });
  assert.ok(first.cursor && posts.cursor);
  assert.ok((await network.select()).local.node === c.node);
  const retry = await network.find({ ...input, requestId: first.requestId });
  assert.ok(retry.records[0].signature === first.records[0].signature);
  const next = { ...input, requestId: first.requestId, cursor: first.cursor };
  assert.ok((await network.find(next)).records[0].signature !== first.records[0].signature);
  assert.ok(network.node === a.node && a.searches === 4 && c.searches === 0);
  await network.refresh({ routing: { search: [route(c)] } });
  assert.ok(network.node === c.node);
  assert.equal((await network.find(next)).code, 'INVALID_INPUT');
  await assert.rejects(network.lookup({ ...terms, limit: 1, cursor: posts.cursor }), invalid);
  assert.equal(c.searches + b.searches + d.searches, 0);
  assert.equal((await network.find(input)).records.length, 1);
  assert.equal(c.searches, 1);
});

test('selected site failure never retries the query or silently selects a second group', async t => {
  const [a, b, c, d] = await sites(t, graph);
  t.mock.method(crypto, 'randomInt', () => 0);
  const routing = { search: [route(a), route(c)], groups: [route(a), route(c)] };
  const network = await joinNetwork(a.node, { ...permitted, routing });
  const before = c.requests + d.requests;
  await a.stop();
  assert.equal((await network.find(query)).status, 'unavailable');
  assert.equal((await network.lookup(terms)).status, 'unavailable');
  await assert.rejects(network.select(), unavailable);
  assert.ok(network.node === a.node);
  assert.equal(c.requests + d.requests, before);
  await network.refresh();
  assert.ok(network.node === c.node);
  assert.equal(b.searches + c.searches + d.searches, 0);
  assert.ok((await network.select()).local.node === c.node);
});

function actor(stack, root, name, pair) {
  const host = openHost({ path: join(root, name), create: true });
  stack.defer(() => host.close());
  const office = openPostbox({
    path: join(root, name + '.office'), create: true, host, channels: [pair.local, pair.remote],
  });
  stack.defer(() => office.close());
  const chat = createChat({ office, ...pair, authorize: async () => true });
  return { host, office, chat };
}

test('a paused group still resolves originals, reconciles receipts and carries existing messages', async t => {
  const [a, b, c, d] = await sites(t, graph);
  const network = await joinNetwork(a.node, {
    ...permitted, routing: { search: [route(a)], groups: [route(b)] },
  });
  const original = await network.select({ mail: true });
  assert.ok(original.local.node === b.node);
  using temp = mkdtempDisposableSync(join(tmpdir(), 'ew-routing-'));
  const root = realpathSync(temp.path);
  using stack = new DisposableStack();
  const writer = actor(stack, root, 'writer', original);
  const until = Date.now() + 600_000;
  const contact = await writer.office.reserve(until);
  let loseRead = true;
  const channel = {
    ...original.local,
    read(key) {
      if (loseRead) {
        loseRead = false;
        throw new Error('offline');
      }
      return original.local.read(key);
    },
  };
  const publisher = createPublisher({ channel, host: writer.host, confirm: async () => true });
  const draft = { text: '京都民宿 中日双语', keywords: [], audience: 'public', contact, expiresAt: null };
  const pending = await publisher.publish(draft);
  assert.equal(pending.status, 'pending');
  const key = { id: pending.id, owner: pending.owner };
  const { record } = await original.local.read(key);
  a.directory.merge({ record });
  const reader = actor(stack, root, 'reader', await network.resolve(record));
  await reader.office.reserve(until);
  const sent = await reader.chat.ask({ record, text: '合成问题', scope: '合成范围', until: until - 1000 });
  assert.equal(sent.copies, 2);

  await network.refresh({ routing: { search: [], groups: [route(a, 0), route(c)] } });
  assert.equal(network.node, null);
  assert.ok((await network.select({ mail: true })).local.node === c.node);
  assert.ok((await network.resolve(record)).local.pair === a.pair);
  const received = await writer.chat.receive();
  assert.ok(received.letters.length === 1 && received.letters[0].mid === sent.mid);
  assert.equal((await reader.chat.status(sent.mid)).status, 'taken');
  assert.equal((await publisher.resume(key.id, { retry: true })).status, 'published');
  assert.equal(b.submissions, 1);
  assert.equal((await publisher.edit(key.id, { ...draft, text: '京都民宿 中日双语 改版' })).status, 'published');
  assert.equal((await publisher.withdraw(key.id)).status, 'withdrawn');
  assert.equal(b.submissions, 3);
  assert.equal(a.submissions + c.submissions + d.submissions, 0);
  assert.equal((await checkPair(original, key)).status, 'withdrawn');
  await assert.rejects(network.resolve(record));
});
