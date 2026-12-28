import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner } from '../../../core/index.mjs';
import { createPublisher } from '../index.mjs';
import { draft, edit, error, fixture, service } from './support.mjs';

test('no signer or trusted confirmation leaves only a draft, denial never creates an address', async () => {
  const { channel, host, log, reads, submitted, publisher } = fixture();
  for (const options of [{}, { host }, { host: {}, confirm: () => true }]) {
    const result = await createPublisher({ channel, ...options }).publish(draft);
    assert.equal(result.status, 'draft');
    assert.deepEqual(result.draft, draft);
  }
  assert.deepEqual(await createPublisher({ channel }).list(), []);
  for (const response of [false, undefined, 1, 'true', { approved: true }]) {
    const outcome = await publisher(async () => response).publish(draft);
    assert.equal(outcome.status, 'cancelled');
  }
  assert.deepEqual(host.identity(), { state: 'new' });
  assert.equal(log.length + reads.length + submitted.length, 0);
});

test('no implicit scope, keyword or deadline changes, and no accessors', async () => {
  const { publisher, log, submitted } = fixture();
  let asked = 0;
  const p = publisher(() => { asked++; return true; });
  const cases = [
    null, [], { ...draft, audience: 'friends' }, { ...draft, contact: true },
    { ...draft, expiresAt: undefined }, { ...draft, expiresAt: 'next week' },
    { ...draft, private: 'personal' }, { ...draft, text: '京'.repeat(1366) },
    { ...draft, keywords: ['京'.repeat(33)] }, { ...draft, keywords: Array(3) },
    Object.defineProperty({ ...draft }, 'text', { get() { assert.fail('getter'); } }),
  ];
  for (const key of Object.keys(draft)) {
    const partial = { ...draft };
    delete partial[key];
    cases.push(partial);
  }
  for (const input of cases) await assert.rejects(p.publish(input), { code: 'INVALID_INPUT' });
  assert.equal((await p.publish({ ...draft, expiresAt: 1 })).status, 'draft');
  assert.equal(log.length + asked + submitted.length, 0);
});

test('publish, reopen, edit and withdraw use one identity and a single exact preview per action', async () => {
  const { publisher, host, log, channel, submitted, reads, faults } = fixture();
  const previews = [];
  const approve = async preview => { previews.push(structuredClone(preview)); return true; };
  const expiresAt = Date.now() + 86_400_000;
  const input = { ...structuredClone(draft), expiresAt };
  const pending = publisher(approve).publish(input);
  input.text = 'later change';
  input.keywords[0] = 'later change';
  const first = await pending;
  assert.equal(first.status, 'published');
  assert.equal(first.acknowledged, true);
  assert.equal(first.version, 1);
  assert.equal(previews[0].createOwner, true);
  assert.match(previews[0].address, /create and manage a new address after you approve/);
  assert.match(previews[0].visibility, /Public across the network.*Display only.*No contact/);
  assert.match(previews[0].expiresAtLocal, /GMT|UTC/);
  assert.deepEqual(previews[0].keywords, draft.keywords);
  assert.equal(previews[0].text, draft.text);
  assert.equal(submitted[0].body.text, draft.text);
  const second = await publisher(approve).edit(first.id, edit);
  assert.equal(second.version, 2);
  assert.equal(second.status, 'published');
  assert.equal(previews[1].original.text, draft.text);
  assert.equal(previews[1].expiresAtLocal, 'No expiry');
  assert.equal(previews[1].original.expiresAtLocal, previews[0].expiresAtLocal);
  faults.before = record => {
    const saved = host.get(channel.node, first.id);
    assert.equal(saved.value.status, 'pending');
    assert.deepEqual(saved.value.record, record);
  };
  const last = await publisher(approve).withdraw(first.id);
  assert.equal(last.status, 'withdrawn');
  assert.equal(last.version, 3);
  assert.equal(previews[2].original.text, edit.text);
  assert.deepEqual(previews.map(p => p.action), ['publish', 'edit', 'withdraw']);
  assert.deepEqual(previews.map(p => p.operation), ['Publish a new post', 'Edit this post', 'Withdraw this post']);
  assert.ok(previews.every(p => p.node === channel.node && p.id === first.id && p.contact === false));
  assert.ok([first, second, last].every(result => result.owner === host.identity().owner));
  assert.deepEqual(submitted[2].body, { action: 'withdraw', owner: first.owner, id: first.id, version: 3 });
  assert.equal(log.filter(action => action === 'ensure').length, 1);
  assert.equal(reads.length, 7);
  assert.deepEqual(await publisher().list(), [last]);
  assert.equal((await publisher().edit(first.id, draft)).status, 'conflict');
  assert.equal(submitted.length, 3);
});

test('reentry, a changed preview or different destination cannot authorize a signature', async () => {
  const { publisher, log, submitted, channel } = fixture();
  const p = publisher(async preview => {
    await assert.rejects(p.publish(draft), { code: 'BUSY' });
    await assert.rejects(publisher().publish(draft), { code: 'BUSY' });
    preview.keywords.push('extra');
    return true;
  });
  await assert.rejects(p.publish(draft), { code: 'PREVIEW_CHANGED' });
  const switched = publisher(() => { channel.node = 'https://other.test'; return true; });
  await assert.rejects(switched.publish(draft), { code: 'TARGET_CHANGED' });
  assert.equal(log.length + submitted.length, 0);
});

test('the target must be a canonical HTTPS or loopback origin, including other 127/8 addresses', async () => {
  for (const node of ['http://127.23.45.67:54321', 'http://[::1]', 'http://localhost', 'https://host.test']) {
    const { channel } = service(node);
    assert.equal((await createPublisher({ channel }).publish(draft)).status, 'draft');
  }
  for (const node of ['http://127.example.test', 'http://remote.test', 'https://a.test/other', 'http://127.0.0.1:0']) {
    assert.throws(() => createPublisher({ channel: service(node).channel }), { code: 'INVALID_INPUT' });
  }
});

test('an unknown owner, changed owner, invalid signer and failed persistence all stop before submission', async () => {
  const { publisher, log, submitted, host } = fixture();
  await assert.rejects(publisher(() => true, {
    ...host, identity: () => { throw error('PRIVATE'); },
  }).publish(draft), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  await assert.rejects(publisher().withdraw('x'), { code: 'IDENTITY_UNKNOWN' });
  assert.equal(log.length, 0);
  host.ensureOwner();
  let swapped = false;
  const other = createOwner();
  const switched = { ...host, identity: () => swapped ? { state: 'ready', owner: other.owner } : host.identity() };
  await assert.rejects(publisher(() => { swapped = true; return true; }, switched).publish(draft),
    { code: 'IDENTITY_CHANGED' });
  const signer = { ...host, sign: body => host.sign({ ...body, text: 'altered' }) };
  await assert.rejects(publisher(() => true, signer).publish(draft), { code: 'INVALID_RECORD' });
  for (const put of [
    () => { throw error('CAPACITY'); },
    (node, id, revision, value) => ({ revision: revision + 1, value }),
  ]) {
    const result = publisher(() => true, { ...host, put }).publish(draft);
    if (put.length) assert.equal((await result).status, 'conflict');
    else await assert.rejects(result, { code: 'CAPACITY' });
  }
  assert.equal(submitted.length, 0);
});
