import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { connectMeshNode } from '../../connection/index.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, post, sites, unavailable } from './sites.mjs';

function key(record) {
  const { owner, id } = record.body;
  return { owner, id };
}

// Track only socket identities and counts inside this test. Retain no
// identifiers from the request and never print full records on a mismatch.
function track(site) {
  const sockets = [];
  site.server.on('request', req => {
    if (req.url === '/v1/read') sockets.push(req.socket);
  });
  return sockets;
}

test('reopen both original sites, verify sixteen current reads and five pairs without reviving stale hits',
  async t => {
    const [a, b] = await sites(t, [{ peer: 1 }, { peer: 0 }]);
    const five = Array.from({ length: 5 }, () => post(a));
    const revised = createOwner();
    const ended = createOwner();
    const old = post(a, revised);
    const removed = post(a, ended);
    const eighth = post(a);
    const edit = post(a, revised, { text: 'updated', version: 2 });
    const withdrawal = signPost({
      ...key(removed), pair: a.pair, action: 'withdraw', version: 2,
    }, ended.privateKey);
    for (const record of [...five, old, removed, eighth, edit, withdrawal]) {
      await a.directory.submit(record);
      await b.directory.merge({ record });
    }
    const prior = await joinNetwork(a.node, permitted);
    const original = await prior.resolve(five[0]);
    await a.stop();
    await b.stop();
    await assert.rejects(prior.resolve(five[0]), unavailable);

    await a.restart();
    const partial = await joinNetwork(a.node, permitted);
    await assert.rejects(partial.resolve(five[0]), unavailable);
    await b.restart();
    const active = [track(a), track(b)];
    const reopened = await Promise.all([a, b].map(site => connectMeshNode(site.node)));
    for (const [i, channel] of reopened.entries()) {
      const before = i === 0 ? original.local : original.remote;
      assert.ok(channel.card.body.key === before.card.body.key);
      for (const record of [...five, eighth, edit, withdrawal]) {
        const result = await channel.read(key(record));
        assert.ok(result.record?.signature === record.signature);
      }
      assert.equal(active[i].length, 8);
      assert.equal(new Set(active[i]).size, 1);
    }
    // The missing arm is not silently acquired by an old partial join.
    await assert.rejects(partial.resolve(five[0]), unavailable);
    await partial.refresh();
    for (const record of five) {
      const group = await partial.resolve(record);
      assert.ok(group.local.node === a.node && group.remote.node === b.node);
    }
    await assert.rejects(partial.resolve(old), unavailable);
    await assert.rejects(partial.resolve(removed), unavailable);
    for (const sockets of active) {
      assert.equal(sockets.length, 8 + 5 + 2);
      assert.equal(new Set(sockets.slice(8)).size, 1);
      assert.ok(sockets[0] !== sockets[8]);
    }
  });

test('one warm original read fails without replay, and permission gates each subsequent use', async t => {
  const [a, b] = await sites(t, [{ peer: 1 }, { peer: 0 }]);
  const record = post(a);
  await a.directory.submit(record);
  await b.directory.merge({ record });
  let permittedB = true;
  const network = await joinNetwork(a.node, { allowNode: node => node === a.node || permittedB });
  const left = track(a);
  const right = track(b);
  await network.resolve(record);
  let interrupt = true;
  b.server.prependListener('request', (req, res) => {
    if (req.url === '/v1/read' && interrupt) res.destroy();
  });
  await assert.rejects(network.resolve(record), unavailable);
  assert.equal(left.length, 2);
  assert.equal(right.length, 2);
  assert.ok(right[0] === right[1]);
  interrupt = false;
  await network.resolve(record);
  assert.equal(right.length, 3);
  assert.ok(right[1] !== right[2]);
  permittedB = false;
  await assert.rejects(network.resolve(record), unavailable);
  assert.equal(right.length, 3);
  assert.equal(left.length, 4);
});
