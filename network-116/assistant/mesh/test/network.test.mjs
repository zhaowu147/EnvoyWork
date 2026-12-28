import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { checkPair } from '../../pair/index.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, post, query, sites, terms, unavailable } from './sites.mjs';

const layout = [
  { neighbors: [1, 4] }, { neighbors: [0, 2] },
  { peer: 3, mail: true }, { peer: 2, mail: true, neighbors: [1] }, {},
];

for (const path of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  test('one entry reaches a reciprocal group through a cycle via ' + path, async t => {
    const [entry, bridge, a, b, denied] = await sites(t, layout);
    const network = await joinNetwork(entry.node + path, {
      allowNode: async origin => origin === denied.node ? 'true' : true,
    });
    assert.ok(network.node === entry.node);
    assert.equal(denied.requests, 0);
    assert.equal(bridge.requests, 1);
    const pair = await network.select({ mail: true });
    assert.ok(pair.local.node === a.node && pair.remote.node === b.node);

    // Isolate assistant verification from sync timing: apply a real signed
    // change independently at the mirror and selected index.
    const author = createOwner();
    const record = post(a, author, { text: '京都民宿 中日双语 ' + denied.node });
    await pair.local.submit(record);
    b.directory.merge({ record });
    entry.index.merge({ record });

    const [found, posts] = await Promise.all([network.find(query), network.lookup(terms)]);
    for (const page of [found, posts]) {
      assert.equal(page.status, 'found');
      assert.equal(page.coverage, 'local');
      assert.equal(page.scope, 'mesh');
      assert.equal(page.records.length, 1);
      assert.ok(page.records[0].signature === record.signature);
    }
    assert.ok(found.requestId.startsWith(entry.index.peopleEpoch + '.'));
    assert.equal(found.evidence[0].rank, 2);
    const sources = await network.resolve(found.records[0]);
    const key = { owner: author.owner, id: record.body.id };
    assert.ok((await checkPair(sources, key)).confirmed);
    assert.equal(entry.searches, 2);
    assert.equal(entry.reads + bridge.reads, 0);
    assert.equal(a.reads, 4);
    assert.equal(b.reads, 4);
    assert.equal(a.searches + b.searches + bridge.searches, 0);
    assert.equal(a.localSearches + b.localSearches + entry.localSearches, 0);
    assert.equal(denied.requests, 0);
  });
}

test('same owner and ID in two groups: expansion orders both, and one withdrawal affects only its group', async t => {
  const [root, a, b, c, d] = await sites(t, [
    { neighbors: [1, 3] }, { peer: 2 }, { peer: 1 }, { peer: 4 }, { peer: 3 },
  ]);
  const author = createOwner();
  const network = await joinNetwork(root.node, permitted);
  const first = post(a, author);
  const other = post(c, author);
  for (const [record, left, right] of [[first, a, b], [other, c, d]]) {
    left.directory.submit(record);
    right.directory.merge({ record });
    root.index.merge({ record });
  }
  const expand = { ...query, owner: author.owner };
  const both = await network.find(expand);
  assert.equal(both.status, 'found');
  assert.deepEqual(both.records.map(hit => hit.body.pair), [a.pair, c.pair].sort());
  assert.equal((await network.find(query)).records.length, 1);
  const withdrawn = signPost({
    action: 'withdraw', owner: author.owner, id: first.body.id, pair: a.pair, version: 2,
  }, author.privateKey);
  a.directory.submit(withdrawn);
  const partial = await network.find(expand);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.records.length, 1);
  assert.ok(partial.records[0].signature === other.signature);
  assert.ok((await network.resolve(other)).local.pair === c.pair);
  await assert.rejects(network.resolve(first));
});

test('a known or unknown origin group cannot be substituted for another, even if the words match', async t => {
  const [root, a, b, c, d] = await sites(t, [
    { neighbors: [1] }, { peer: 2 }, { peer: 1 }, { peer: 4 }, { peer: 3 },
  ]);
  const network = await joinNetwork(root.node, permitted);
  const author = createOwner();
  const unknown = post(c, author);
  const known = post(a, author);
  for (const site of [a, b]) site.directory.submit(known);
  for (const site of [c, d]) site.directory.submit(unknown);
  root.index.merge({ record: unknown });
  const miss = await network.find(query);
  assert.equal(miss.status, 'partial');
  assert.equal(miss.records.length, 0);
  await assert.rejects(network.resolve(unknown), unavailable);
  assert.equal(a.reads + b.reads + c.requests + d.requests, 0);
  await assert.rejects(network.select({ mail: true }), unavailable);
  assert.ok((await network.select()).local.node === a.node);
  const empty = await network.lookup({ terms: ['无关条件'] });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.coverage, 'local');
});
