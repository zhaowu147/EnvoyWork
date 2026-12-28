import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { checkPair } from '../../pair/index.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, post, query, sites, terms, unavailable } from './sites.mjs';

test('host approval gates the first contact, fallback, refresh, and use of previously issued channels', async t => {
  const [entry, a, b] = await sites(t, [{}, { peer: 2 }, { peer: 1 }]);
  for (const allowNode of [async () => false, () => 'true', () => { throw new Error('refused'); }]) {
    await assert.rejects(joinNetwork(entry.node, { allowNode }), unavailable);
  }
  assert.equal(entry.requests, 0);
  let granted = true;
  const network = await joinNetwork(entry.node, {
    allowNode: async node => granted && node !== entry.node, alternatives: [a.node + '/mcp'],
  });
  assert.ok(network.node === a.node);
  const group = await network.select();
  const before = a.requests + b.requests;
  granted = false;
  await assert.rejects(group.local.read({ owner: createOwner().owner, id: 'check' }), unavailable);
  assert.equal((await network.lookup(terms)).status, 'unavailable');
  await assert.rejects(network.refresh(), unavailable);
  assert.equal(network.node, null);
  await assert.rejects(network.find(query), unavailable);
  assert.equal(entry.requests + a.requests + b.requests, before);
  granted = true;
  await network.refresh();
  assert.ok(network.node === a.node);
});

test('losing the entry moves no words or cursor until the host asks again', async t => {
  const [entry, backup, a, b] = await sites(t, [
    { neighbors: [1] }, { neighbors: [2] }, { peer: 3 }, { peer: 2 },
  ]);
  for (let i = 0; i < 2; i++) {
    const record = post(a);
    for (const site of [a, b]) site.directory.submit(record);
    for (const site of [entry, backup]) site.index.merge({ record });
  }
  const network = await joinNetwork(entry.node, permitted);
  const first = await network.find({ ...query, limit: 1 });
  const posts = await network.lookup({ ...terms, limit: 1 });
  assert.ok(first.cursor && posts.cursor);
  await entry.stop();
  assert.equal((await network.lookup(terms)).status, 'unavailable');
  assert.equal(backup.searches, 0);
  await Promise.all([network.refresh(), network.refresh()]);
  assert.ok(network.node === backup.node);
  assert.equal(backup.searches, 0);
  const old = await network.find({ ...query, limit: 1, requestId: first.requestId, cursor: first.cursor });
  assert.equal(old.code, 'INVALID_INPUT');
  await assert.rejects(network.lookup({ ...terms, cursor: posts.cursor }), { code: 'INVALID_INPUT' });
  assert.equal(backup.searches, 0);
  assert.equal((await network.find(query)).records.length, 2);
  await entry.restart();
  await network.refresh();
  assert.ok(network.node === backup.node);
  assert.equal(entry.searches, 2);
});

for (const seen of ['newer', 'withdrawn', 'conflict']) {
  test('signed ' + seen + ' state survives refresh, index switch and a rollback of both mirrors', async t => {
    const [entry, backup, a, b] = await sites(t, [
      { neighbors: [1] }, { neighbors: [2] }, { peer: 3 }, { peer: 2 },
    ]);
    const author = createOwner();
    const old = post(a, author);
    for (const site of [a, b]) site.directory.submit(old);
    for (const site of [entry, backup]) site.index.merge({ record: old });
    const network = await joinNetwork(entry.node, permitted);
    const { records } = await network.find(query);
    assert.equal(records.length, 1);
    const pair = await network.resolve(records[0]);
    if (seen === 'conflict') {
      await a.restart({ resetDirectory: true });
      a.directory.submit(post(a, author, { text: '京都民宿 中日双语 同版异文' }));
    } else if (seen === 'withdrawn') {
      a.directory.submit(signPost({
        action: 'withdraw', pair: a.pair, owner: author.owner, id: old.body.id, version: 2,
      }, author.privateKey));
    } else {
      const next = post(a, author, { text: '京都民宿 中日双语 改版', version: 2 });
      a.directory.submit(next);
      b.directory.submit(next);
    }
    const stale = await network.lookup(terms);
    assert.equal(stale.records.length, 0);
    assert.notEqual(stale.status, 'empty');
    const key = { owner: author.owner, id: old.body.id };
    assert.ok((await checkPair(pair, key)).status !== 'missing');
    await entry.stop();
    for (const site of [a, b]) {
      await site.restart({ resetDirectory: true });
      site.directory.submit(old);
    }
    await network.refresh();
    assert.ok(network.node === backup.node);
    const checked = await network.find(query);
    assert.equal(checked.status, 'partial');
    assert.equal(checked.records.length, 0);
    await assert.rejects(network.resolve(old));
    const restored = await network.select();
    assert.equal((await checkPair(restored, key)).confirmed, false);
  });
}

test('choose a live reciprocal group with two mailboxes, never substitute an offline pair', async t => {
  const [a, b, c, d] = await sites(t, [
    { peer: 1, neighbors: [2], mail: true }, { peer: 0, mail: true },
    { peer: 3, mail: true }, { peer: 2, mail: true },
  ]);
  const network = await joinNetwork(a.node, permitted);
  assert.ok((await network.select({ mail: true })).local.node === a.node);
  await b.stop();
  assert.ok((await network.select({ mail: true })).local.node === c.node);
  const record = post(a);
  a.directory.submit(record);
  a.index.merge({ record });
  assert.equal((await network.find(query)).records.length, 0);
  await assert.rejects(network.resolve(record));
  assert.equal(c.reads + d.reads, 0);
  assert.ok(network.node === a.node);
});

test('a replaced persistent node key is not silently adopted on reconnect', async t => {
  const [entry] = await sites(t, [{}]);
  const network = await joinNetwork(entry.node, permitted);
  await entry.restart({ replaceKey: true });
  await assert.rejects(network.refresh(), unavailable);
  assert.equal(network.node, null);
  await assert.rejects(network.lookup(terms), unavailable);
  assert.equal(entry.searches, 0);
});
