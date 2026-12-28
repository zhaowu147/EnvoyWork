import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublisher } from '../../publisher/index.mjs';
import { draft, service } from '../../publisher/test/support.mjs';
import { fixture } from './helpers.mjs';

async function published(t, single = false) {
  const { user, channels, until } = fixture(t);
  const selected = single ? [channels[0]] : channels;
  const b = user('author', selected);
  const contact = await b.office.reserve(until);
  const a = service(channels[0].node);
  const surviving = single ? { node: channels[0].node } : channels[1];
  Object.assign(a.channel, single ? { mailKey: channels[0].mailKey } : channels[0]);
  const publisher = createPublisher({ host: b.host, channel: a.channel, confirm: () => true });
  const result = await publisher.publish({ ...draft, contact });
  assert.equal(result.status, 'published');
  const original = a.posts.get(result.id);
  assert.equal(b.office.allowsPost(original, surviving), true);
  return { b, a, surviving, original, publisher, id: result.id, selected };
}

for (const change of ['withdraw', 'close', 'edit', 'pending withdrawal']) {
  test('a surviving stale site cannot override a local ' + change + ' after reopening', async t => {
    const { b, a, surviving, original, publisher, id } = await published(t);
    if (change === 'pending withdrawal') {
      a.faults.before = () => { throw new Error('offline'); };
      assert.equal((await publisher.withdraw(id)).status, 'pending');
    } else if (change === 'withdraw') {
      assert.equal((await publisher.withdraw(id)).status, 'withdrawn');
    } else {
      const contact = change === 'edit' ? original.body.contact : false;
      const state = await publisher.edit(id, { ...draft, contact, text: 'updated' });
      assert.equal(state.status, 'published');
      assert.equal(b.office.allowsPost(a.posts.get(id), surviving), change === 'edit');
    }
    const office = b.reopen([surviving]);
    assert.equal(office.allowsPost(original, surviving), false);
    assert.equal(office.allowsPost(original, a.channel), false);
  });
}

test('same-version fork and recorded conflict both stop an otherwise valid first question', async t => {
  const { b, a, original, surviving, publisher, id } = await published(t);
  const fork = b.host.sign({ ...original.body, text: 'fork' });
  assert.equal(b.office.allowsPost(fork, surviving), false);
  a.posts.set(id, fork);
  assert.equal((await publisher.resume(id)).status, 'conflict');
  const office = b.reopen([surviving]);
  assert.equal(office.allowsPost(original, surviving), false);
  assert.equal(office.allowsPost(fork, surviving), false);
});

test('one remaining site can use an exact signed original without a local operation', async t => {
  const { b, original, surviving, selected } = await published(t);
  const other = b.host.sign({ ...original.body, id: 'direct' });
  const office = b.reopen([surviving]);
  assert.equal(office.allowsPost(original, surviving), true);
  assert.equal(office.allowsPost(other, surviving), true);
  assert.equal(office.allowsPost({ ...other, signature: original.signature }, surviving), false);
  assert.equal(office.allowsPost(other, { node: selected[0].node }), false);
});

test('single-site lookup honors its own journal; unreadable evidence must never mean absent', async t => {
  const { b, a, surviving, original, id } = await published(t, true);
  const row = b.host.get(a.channel.node, id);
  b.host.put(a.channel.node, id, row.revision, { ...row.value, record: null });
  assert.throws(() => b.office.allowsPost(original, surviving), { code: 'UNAVAILABLE' });
  b.host.close();
  assert.throws(() => b.office.allowsPost(original, surviving), { code: 'UNAVAILABLE' });
});
