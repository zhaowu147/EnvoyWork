import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { boundedCalls } from '../../finder/index.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, post, query, sites, unavailable } from './sites.mjs';

function publish(a, b, index, record) {
  a.directory.submit(record);
  b.directory.merge({ record });
  index.merge({ record });
}

function sum(sites) {
  return sites.reduce((total, site) => total + site.requests, 0);
}

for (const entry of ['/', '/mcp', '/agent/v1/SKILL.md']) {
  test('five people, three warm requests and ten original states via ' + entry, async t => {
    const [a, b] = await sites(t, [
      { peer: 1, batchRead: true }, { peer: 0, batchRead: true },
    ]);
    for (let i = 0; i < 5; i++) publish(a, b, a.index, post(a));
    const network = await joinNetwork(a.node + entry, permitted);
    const before = sum([a, b]);
    const first = await network.find(query);
    assert.equal(first.status, 'found');
    assert.equal(first.records.length, 5);
    assert.equal(first.evidence.length, 5);
    assert.equal(sum([a, b]) - before, 3);
    assert.equal(a.searches, 1);
    assert.equal(b.searches + b.localSearches + a.localSearches, 0);
    assert.equal(a.reads, 5);
    assert.equal(b.reads, 5);
    const retry = await network.find({ ...query, requestId: first.requestId });
    assert.ok(JSON.stringify(first) === JSON.stringify(retry));
    assert.equal(sum([a, b]) - before, 6);
  });
}

test('interleaved groups and mixed capabilities keep the index order and contact only the right sources', async t => {
  const [entry, a, b, c, d] = await sites(t, [
    { neighbors: [1, 3] },
    { peer: 2, batchRead: true }, { peer: 1, batchRead: true },
    { peer: 4, batchRead: true }, { peer: 3 },
  ]);
  const author = createOwner();
  const records = [];
  for (let i = 0; i < 12; i++) {
    const [left, right] = i % 2 === 0 ? [a, b] : [c, d];
    const record = post(left, author, { id: 'p' + String(i).padStart(2, '0') });
    publish(left, right, entry.index, record);
    records.push(record);
  }
  const network = await joinNetwork(entry.node, permitted);
  const before = [entry, a, b, c, d].map(site => site.requests);
  const result = await network.find({ ...query, owner: author.owner, limit: 12 });
  assert.equal(result.status, 'found');
  assert.equal(result.records.length, 12);
  assert.ok(result.records.every((r, i) => r.signature === records[i].signature));
  assert.deepEqual([entry, a, b, c, d].map((site, i) => site.requests - before[i]), [1, 2, 2, 6, 6]);
  assert.deepEqual([entry, a, b, c, d].map(site => site.reads), [0, 6, 6, 6, 6]);
  assert.equal(a.searches + b.searches + c.searches + d.searches, 0);
});

test('a batch channel checks the host again and cannot outlive its card', async t => {
  const [a, b] = await sites(t, [{ peer: 1, batchRead: true }, { peer: 0, batchRead: true }]);
  const author = createOwner();
  const record = post(a, author);
  publish(a, b, a.index, record);
  let allowed = true;
  const network = await joinNetwork(a.node, { allowNode: origin => origin !== b.node || allowed });
  const { remote } = await network.select();
  const input = { keys: [{ owner: author.owner, id: record.body.id }] };
  assert.equal(typeof remote.readBatch, 'function');
  const before = b.requests;
  allowed = false;
  await assert.rejects(remote.readBatch(input), unavailable);
  assert.equal((await network.find(query)).records.length, 0);
  assert.equal(b.requests, before);
  allowed = true;
  assert.equal((await remote.readBatch(input)).items.length, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(300_001);
  await assert.rejects(remote.readBatch(input), unavailable);
  assert.equal(b.requests, before + 1);
});

test('permission arriving past a shorter group deadline cannot start a late single or batch read', async t => {
  const [a, b] = await sites(t, [{ peer: 1, batchRead: true }, { peer: 0, batchRead: true }]);
  let elapsed = 0;
  let lag = 0;
  const network = await joinNetwork(a.node, { allowNode() {
    elapsed += lag;
    return true;
  } });
  const { remote } = await network.select();
  const { owner, id } = post(a).body;
  const call = boundedCalls(remote, remote.node);
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => realNow() + elapsed);
  for (const [name, request] of [['read', { owner, id }], ['readBatch', { keys: [{ owner, id }] }]]) {
    const before = b.requests;
    lag = 500;
    assert.equal(await call(name, request, performance.now() + 200), null);
    assert.equal(b.requests, before);
    lag = 0;
    assert.ok(await call(name, request, performance.now() + 1000));
    assert.equal(b.requests, before + 1);
  }
});

test('withdrawal seen through a batch survives a mesh refresh and a rolled-back origin', async t => {
  const [root, a, b] = await sites(t, [
    { neighbors: [1] }, { peer: 2, batchRead: true }, { peer: 1, batchRead: true },
  ]);
  const author = createOwner();
  const record = post(a, author);
  publish(a, b, root.index, record);
  const network = await joinNetwork(root.node, permitted);
  a.directory.submit(signPost({
    action: 'withdraw', pair: a.pair, owner: author.owner, id: record.body.id, version: 2,
  }, author.privateKey));
  await b.stop();
  const stale = await network.find(query);
  assert.equal(stale.records.length, 0);
  assert.equal(a.reads, 1);
  await a.restart({ resetDirectory: true });
  a.directory.submit(record);
  await b.restart();
  await network.refresh();
  const after = await network.find(query);
  assert.equal(after.status, 'partial');
  assert.equal(after.records.length, 0);
  await assert.rejects(network.resolve(record));
});

for (const replaceMail of [false, true]) {
  test('signed mailbox pause keeps public access, then ' +
    (replaceMail ? 'refuses a new key' : 'restores only the original key'), async t => {
    const [a, b] = await sites(t, [
      { peer: 1, mail: true, batchRead: true }, { peer: 0, mail: true, batchRead: true },
    ]);
    const record = post(a);
    publish(a, b, a.index, record);
    b.index.merge({ record });
    const network = await joinNetwork(a.node, permitted);
    const original = (await network.select({ mail: true })).local;
    const key = { owner: record.body.owner, id: record.body.id };
    const oldMail = original.mail;
    const oldRead = original.readBatch;
    await a.restart({ pauseMail: true });
    await network.refresh();
    assert.ok(network.node === a.node);
    const paused = (await network.select()).local;
    assert.equal(paused.mailKey, undefined);
    assert.equal(paused.mail, undefined);
    await assert.rejects(network.select({ mail: true }), unavailable);
    assert.equal((await network.find(query)).status, 'found');
    const before = a.requests;
    await assert.rejects(oldMail({}), unavailable);
    await assert.rejects(oldRead({ keys: [key] }), unavailable);
    assert.equal(a.requests, before);

    await a.restart({ replaceMail });
    await network.refresh();
    const resumed = a.requests;
    await assert.rejects(oldMail({}), unavailable);
    await assert.rejects(oldRead({ keys: [key] }), unavailable);
    await assert.rejects(paused.read(key), unavailable);
    assert.equal(a.requests, resumed);
    if (replaceMail) {
      assert.ok(network.node !== a.node);
      await assert.rejects(network.select(), unavailable);
      await assert.rejects(network.select({ mail: true }), unavailable);
      assert.equal((await network.find(query)).records.length, 0);
    } else {
      const restored = (await network.select({ mail: true })).local;
      assert.ok(restored.mailKey === original.mailKey);
      assert.equal(typeof restored.mail, 'function');
      assert.equal((await restored.read(key)).status, 'active');
      assert.equal((await network.find(query)).status, 'found');
    }
  });
}

test('a previously unbound mailbox cannot be silently enrolled by refresh', async t => {
  const [a] = await sites(t, [{ peer: 1 }, { peer: 0, mail: true }]);
  const network = await joinNetwork(a.node, permitted);
  const earlier = (await network.select()).local;
  assert.equal(earlier.mail, undefined);
  a.mail = true;
  await a.restart();
  await network.refresh();
  assert.ok(network.node !== a.node);
  await assert.rejects(network.select({ mail: true }), unavailable);
  await assert.rejects(earlier.read({ owner: createOwner().owner, id: 'example' }), unavailable);
});
