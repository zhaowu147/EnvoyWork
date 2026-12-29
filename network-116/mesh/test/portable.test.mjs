import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { portableHead, signPortable } from '../../core/portable.mjs';
import { startMesh, startPortable } from '../index.mjs';
import { epoch, feed, indexFixture, item, local, peer, server, until } from './helpers.mjs';

const author = createOwner();
const link = t => server(t, { portable: true });
const post = (id, fields = {}) => signPortable({
  action: 'publish', audience: 'public', contact: false, expiresAt: null, id, keywords: [],
  owner: author.owner, portable: 1, text: 'Synthetic notes', version: 1, ...fields,
}, author.privateKey);
const withdrawal = id => signPortable({
  action: 'withdraw', id, owner: author.owner, portable: 1, version: 2,
}, author.privateKey);

test('a portable receiver never reads a local pair or follows a referral and holds only one idle poll', async t => {
  const hint = await link(t);
  const f = await link(t);
  f.hints = [hint.node];
  const directory = feed();
  const seen = [];
  let held;
  f.answer = (input, res) => {
    const batch = f.source.changes(input);
    seen.push(res.req.headersDistinct.prefer);
    if (!input.wait) return batch;
    held = () => res.end(JSON.stringify(batch));
  };
  const worker = f.start({ directory, peer });
  assert.throws(() => startMesh({ index: f.index, origin: local }), { code: 'BUSY' });
  await until(() => held);
  assert.deepEqual(seen, [undefined, undefined, ['wait=30']]);
  assert.deepEqual(f.source.calls[2], {
    lane: 'withdraw', after: 0, limit: 32, wait: { epoch: f.source.epoch, state: 0 },
  });
  f.source.state.push({ record: post('new') });
  held();
  await until(() => seen.length === 5);
  assert.deepEqual(seen.slice(3), [undefined, ['wait=30']]);
  assert.equal(f.source.calls[4].wait.state, 1);
  assert.equal(f.index.merges.length, 1);
  assert.equal(worker.stats().failures, 0);
  assert.equal(worker.stats().sources, 1);
  assert.equal(hint.gets + hint.unexpected + f.unexpected + directory.calls.length, 0);
  await worker.stop();
  assert.equal(worker.stats().state, 'stopped');
});

test('strict info and signed card checks reject foreign services before any page request', async t => {
  const target = await link(t);
  const service = createOwner();
  const mailbox = createOwner();
  function replace(info, changes) {
    const body = { ...info.portable.card.body, key: service.owner, ...changes };
    info.portable.card = signCard(body, service.privateKey);
    return info;
  }
  for (const bad of [
    info => ({ ...info, version: 116 }), info => ({ ...info, node: target.node }),
    info => ({ ...info, mesh: info.portable }), info => ({ ...info, network: 'different' }),
    info => ({ ...info, portable: { ...info.portable, version: 2 } }),
    info => ({ ...info, portable: { ...info.portable, extra: 1 } }),
    info => replace(info, { node: target.node }),
    info => replace(info, { peer: target.node }),
    info => replace(info, { mailKey: mailbox.owner }),
    info => replace(info, { at: Date.now() - 1000, until: Date.now() - 5 }),
    info => { info.portable.card.body.epoch = epoch(); return info; },
    (_info, res) => { res.writeHead(302, { location: target.node }).end(); },
  ]) {
    const f = await link(t);
    f.describe = res => bad(f.info(), res);
    const worker = f.start();
    await until(() => worker.stats().failures > 0);
    await worker.stop();
    assert.equal(f.unexpected + f.source.calls.length + f.index.writes.length + f.index.merges.length, 0);
  }
  assert.equal(target.gets + target.unexpected, 0);
});

test('a changed key during receipt and on restart never authorizes a merge or resets progress', async t => {
  const f = await link(t);
  f.source.state.push({ record: post('first') });
  f.answer = input => {
    const batch = f.source.changes(input);
    if (batch.items.length) f.rotate();
    return batch;
  };
  const initial = f.start();
  await until(() => initial.stats().failures > 0);
  await initial.stop();
  const saved = f.index.progress(f.node, 'withdraw');
  assert.ok(saved.epoch.startsWith('p11_'));
  assert.equal(f.index.merges.length, 0);
  f.source.epoch = epoch();
  f.source.calls.length = 0;
  const reopened = f.start();
  await until(() => reopened.stats().failures > 0);
  await reopened.stop();
  assert.deepEqual(f.index.progress(f.node, 'withdraw'), saved);
  assert.equal(f.source.calls.length, 0);
});

test('portable and legacy receivers reject each other’s checkpoints and records', async t => {
  const f = await link(t);
  const legacy = await server(t);
  f.source.state.push(item('pair'));
  legacy.source.state.push({ record: post('new') });
  for (const [site, opposite] of [[f, startMesh], [legacy, startPortable]]) {
    const first = site.start();
    await until(() => first.stats().failures > 0);
    await first.stop();
    assert.equal(site.index.progress(site.node, 'state').after, 0);
    assert.equal(site.index.merges.length, 0);
    const next = opposite({ index: site.index, origin: local, neighbors: [site.node] });
    try {
      await until(() => next.stats().failures > 0);
      assert.equal(next.stats().requests, 0);
    } finally { await next.stop(); }
  }
});

test('portable evidence replays an incomplete page and preserves withdrawal priority on generation change', async t => {
  const f = await link(t);
  const old = portableHead(post('expired', { expiresAt: 1 }));
  const conflict = [portableHead(post('fork')), portableHead(post('fork', { text: 'Other' }))];
  f.source.state.push({ expired: old }, item('wrong'), { conflict });
  const receiver = f.start();
  await until(() => receiver.stats().failures > 0);
  assert.deepEqual(f.index.merges, [{ expired: old }]);
  assert.equal(f.index.progress(f.node, 'state').after, 0);
  f.source.state[1] = { record: post('fixed') };
  f.source.withdraw.push({ record: withdrawal('ended') });
  await until(() => f.index.progress(f.node, 'state').after === 3);
  assert.deepEqual(f.index.merges.slice(1), [...f.source.withdraw, ...f.source.state]);
  f.source.epoch = epoch();
  f.source.withdraw = [{ record: withdrawal('before-publication') }];
  f.source.state = [{ record: post('late') }];
  await until(() => f.index.progress(f.node, 'state').after === 1);
  assert.deepEqual(f.index.merges.slice(-2), [...f.source.withdraw, ...f.source.state]);
  assert.equal(receiver.stats().resets, 2);
});

test('portable startup bounds the approved origins and accepts an empty list', async () => {
  const index = indexFixture();
  for (const neighbors of [[local], [peer, peer], [peer + '/path'], ['http://offsite.invalid'],
    Array.from({ length: 9 }, (_, i) => 'http://127.0.0.1:' + (i + 2))]) {
    assert.throws(() => startPortable({ index, origin: local, neighbors }), { code: 'INVALID_INPUT' });
  }
  const worker = startPortable({ index, origin: local });
  assert.equal(worker.stats().sources, 0);
  await worker.stop();
});
