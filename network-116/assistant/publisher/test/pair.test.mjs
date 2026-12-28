import assert from 'node:assert/strict';
import test from 'node:test';
import { pairId, toHead, verifyPost } from '../../../core/index.mjs';
import { createPublisher } from '../index.mjs';
import { draft, edit, error, memory, service } from './support.mjs';

const a = 'https://east.example';
const b = 'https://west.example';
const c = 'https://third.example';
const pair = pairId(a, b);

function paired(node, peer) {
  const site = service(node);
  Object.assign(site.channel, { peer, pair: pairId(node, peer) });
  return site;
}

function setup() {
  const { host, log } = memory();
  const east = paired(a, b);
  const west = paired(b, a);
  const publisher = (site, confirm = () => true) => createPublisher({ host, channel: site.channel, confirm });
  return { host, log, east, west, publisher };
}

test('publish at one site, explicitly edit from its peer, withdraw at the first, all results only local', async () => {
  const { host, east, west, publisher } = setup();
  const previews = [];
  const approve = preview => { previews.push(preview); return true; };
  const first = await publisher(east, approve).publish(draft);
  const { owner, id } = first;
  assert.equal(first.status, 'published');
  assert.equal(first.version, 1);
  assert.equal(west.reads.length + west.submitted.length, 0);
  assert.deepEqual(await publisher(west).list(), []);
  west.posts.set(id, structuredClone(east.posts.get(id)));
  const next = await publisher(west, approve).edit(id, edit);
  assert.equal(next.status, 'published');
  assert.equal(next.version, 2);
  assert.equal(previews[1].original.version, 1);
  assert.equal(previews[1].original.pair, pair);
  // An out-of-date item cannot be used for another edit, even on a fresh publisher.
  assert.equal((await publisher(east, approve).edit(id, draft)).status, 'conflict');
  assert.equal(previews.length, 2);
  east.posts.set(id, structuredClone(west.posts.get(id)));
  const withdrawn = await publisher(east, approve).withdraw(id);
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.version, 3);
  assert.equal(previews[2].original.text, edit.text);
  assert.deepEqual(previews.map(p => [p.node, p.peer, p.pair]), [[a, b, pair], [b, a, pair], [a, b, pair]]);
  for (const result of [first, next, withdrawn]) {
    assert.equal(result.scope, 'local');
    assert.equal(result.pair, pair);
    assert.equal(result.owner, owner);
    assert.equal(result.id, id);
    assert.equal(Object.hasOwn(result, 'confirmed'), false);
  }
  for (const record of [...east.submitted, ...west.submitted]) {
    assert.equal(verifyPost(record).pair, pair);
    assert.equal(toHead(record).pair, pair);
    assert.equal('peer' in record.body, false);
  }
  assert.equal(host.get(a, id).value.peer, b);
  assert.equal(host.get(b, id).value.peer, a);
  assert.equal((await publisher(west, approve).edit(id, draft)).status, 'conflict');
  assert.equal((await publisher(west).resume(id, { retry: true })).status, 'conflict');
  assert.equal(previews.length, 3);
});

test('a disconnected site does not prevent explicit withdrawal from the reachable site', async () => {
  const { publisher, east, west } = setup();
  const { id } = await publisher(east).publish(draft);
  west.posts.set(id, structuredClone(east.posts.get(id)));
  await publisher(west).edit(id, edit);
  west.faults.read = () => { throw error(); };
  const before = west.reads.length;
  const result = await publisher(east, preview => {
    assert.equal(preview.original.version, 1);
    assert.equal(preview.peer, b);
    return true;
  }).withdraw(id);
  assert.equal(result.status, 'withdrawn');
  assert.equal(result.version, 2);
  assert.equal(result.scope, 'local');
  assert.equal(west.reads.length, before);
  assert.equal((await publisher(west).edit(id, draft).catch(err => err)).code, 'UNAVAILABLE');
});

test('incomplete, wrong or swapped directory groups fail before a signature', async () => {
  const { publisher, east, log } = setup();
  for (const change of [
    { pair: undefined }, { peer: undefined }, { peer: a }, { peer: c }, { pair: 'arbitrary' },
    { peer: b + '/' }, { peer: 'http://other.test' },
  ]) {
    const site = { channel: { ...east.channel, ...change } };
    assert.throws(() => publisher(site), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(publisher(east).publish({ ...draft, pair }), { code: 'INVALID_INPUT' });
  await assert.rejects(publisher(east, preview => {
    preview.peer = c;
    preview.pair = pairId(a, c);
    return true;
  }).publish(draft), { code: 'PREVIEW_CHANGED' });
  await assert.rejects(publisher(east, () => {
    east.channel.peer = c;
    east.channel.pair = pairId(a, c);
    return true;
  }).publish(draft), { code: 'TARGET_CHANGED' });
  assert.equal(log.length + east.submitted.length, 0);
});

test('single site, other pair and other endpoint cannot inherit a pending confirmation', async () => {
  const { publisher, east, west, log } = setup();
  const single = service(a);
  const other = paired(a, c);
  east.faults.before = () => { throw error(); };
  const { id } = await publisher(east).publish(draft);
  for (const site of [single, other, west]) {
    assert.deepEqual(await publisher(site).list(), []);
    await assert.rejects(publisher(site).resume(id, { retry: true }),
      error => ['NOT_FOUND', 'INVALID_STATE'].includes(error.code));
    assert.equal(site.reads.length + site.submitted.length, 0);
  }
  const local = await publisher(single).publish(draft);
  assert.equal(local.status, 'published');
  assert.equal('pair' in single.submitted[0].body, false);
  await assert.rejects(publisher(east).resume(local.id), { code: 'INVALID_STATE' });
  assert.deepEqual((await publisher(single).list()).map(item => item.id), [local.id]);
  assert.deepEqual((await publisher(east).list()).map(item => item.id), [id]);
  delete east.faults.before;
  assert.equal((await publisher(east).resume(id, { retry: true })).status, 'published');
  assert.deepEqual(east.submitted[0], east.submitted[1]);
  assert.equal(log.filter(action => action === 'sign').length, 2);
});

test('valid signatures from a different group or mode never become an editable base', async () => {
  const { host, publisher, east } = setup();
  const single = service(a);
  const owner = host.ensureOwner();
  const original = { ...draft, owner, id: 'original', action: 'publish', version: 1 };
  for (const [site, data] of [[east, original], [east, { ...original, pair: pairId(a, c) }],
    [single, { ...original, pair }]]) {
    site.posts.set(original.id, host.sign(data));
    let asked = false;
    const p = publisher(site, () => { asked = true; return true; });
    await assert.rejects(p.edit(original.id, edit), { code: 'UNAVAILABLE' });
    await assert.rejects(p.withdraw(original.id), { code: 'UNAVAILABLE' });
    assert.equal(asked, false);
    assert.equal(site.submitted.length, 0);
  }
});

test('wrong-mode return from the signer or local directory never passes as pair publication', async () => {
  const { host, publisher, east } = setup();
  const stripped = {
    ...host,
    sign({ pair, ...body }) { return host.sign(body); },
  };
  const p = createPublisher({ channel: east.channel, host: stripped, confirm: () => true });
  await assert.rejects(p.publish(draft), { code: 'INVALID_RECORD' });
  assert.equal(east.submitted.length, 0);
  east.faults.read = ({ id }) => {
    const { pair, ...body } = east.posts.get(id).body;
    return { scope: 'local', status: 'active', record: host.sign(body) };
  };
  const outcome = await publisher(east).publish(draft);
  assert.equal(outcome.status, 'pending');
  assert.equal(outcome.acknowledged, true);
  assert.equal(east.submitted.length, 1);
});

test('changing even a correctly recomputed pair after signing cannot redirect a write', async () => {
  const { host, east } = setup();
  const switched = {
    ...host,
    sign(body) {
      const signed = host.sign(body);
      east.channel.peer = c;
      east.channel.pair = pairId(a, c);
      return signed;
    },
  };
  const p = createPublisher({ channel: east.channel, host: switched, confirm: () => true });
  await assert.rejects(p.publish(draft), { code: 'TARGET_CHANGED' });
  assert.equal(east.submitted.length, 0);
  assert.equal(host.list(a).length, 0);
});

test('an older signed terminal withdrawal is remembered even against newer content at the other site', async () => {
  const { publisher, host, east, west } = setup();
  const { id, owner } = await publisher(east).publish(draft);
  await publisher(east).edit(id, edit);
  await publisher(east).edit(id, { ...edit, text: 'third version' });
  west.posts.set(id, structuredClone(east.posts.get(id)));
  east.posts.set(id, host.sign({ action: 'withdraw', pair, owner, id, version: 2 }));
  assert.equal((await publisher(east).resume(id)).status, 'conflict');
  assert.equal(host.get(a, id).value.observed.action, 'withdraw');
  assert.equal((await publisher(west).edit(id, draft)).status, 'conflict');
  assert.equal(west.submitted.length, 0);
});

test('an observed newer signed edit can be explicitly confirmed as a fresh base on the other site', async () => {
  const { publisher, host, east, west } = setup();
  const { id, owner } = await publisher(east).publish(draft);
  const second = host.sign({ ...edit, action: 'publish', pair, owner, id, version: 2 });
  east.posts.set(id, second);
  west.posts.set(id, structuredClone(second));
  assert.equal((await publisher(east).resume(id)).status, 'conflict');
  const outcome = await publisher(west, preview => {
    assert.equal(preview.original.version, 2);
    assert.equal(preview.original.text, edit.text);
    return true;
  }).edit(id, draft);
  assert.equal(outcome.status, 'published');
  assert.equal(outcome.version, 3);
});
