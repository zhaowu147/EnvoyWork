import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublisher } from '../../publisher/index.mjs';
import { fixture, allow, conflict } from './fixture.mjs';

async function paired(t) {
  const state = await fixture(t);
  const { a, b, channels, directories, flags, ask } = state;
  const publisher = createPublisher({ channel: channels[0], host: b.host, confirm: allow });
  const draft = {
    audience: 'public', contact: b.office.route(), expiresAt: null, keywords: [], text: '京都民宿',
  };
  const post = await publisher.publish(draft);
  assert.equal(post.status, 'published');
  const record = channels[0].read({ owner: b.office.owner, id: post.id }).record;
  directories[1].merge({ record });
  const sent = await a.chat().ask({ ...ask, record });
  assert.equal(sent.copies, 2);

  async function change(action) {
    flags[1].offline = true;
    if (action === 'withdraw') {
      assert.equal((await publisher.withdraw(post.id)).status, 'withdrawn');
    } else if (action === 'edit') {
      assert.equal((await publisher.edit(post.id, { ...draft, contact: false })).status, 'published');
    } else if (action === 'conflict') {
      const fork = b.host.sign({ ...record.body, text: '另一份原文' });
      assert.throws(() => channels[0].submit(fork), conflict);
      assert.equal((await publisher.resume(post.id)).status, 'conflict');
    }
    flags[0].offline = true;
    flags[1].offline = false;
    b.reopen([channels[1]]);
  }
  return { ...state, sent, change };
}

for (const action of ['withdraw', 'edit', 'conflict']) {
  test('surviving stale mirror cannot overrule local ' + action + ' at receipt', async t => {
    const { b, change } = await paired(t);
    await change(action);
    const batch = await b.chat().receive();
    assert.equal(batch.available, 1);
    assert.equal(batch.letters.length, 0);
    assert.equal((await b.office.pull()).packets.length, 0);
  });

  test('surviving stale mirror cannot overrule local ' + action + ' at acceptance', async t => {
    const { b, change, sent, accept } = await paired(t);
    assert.equal((await b.chat().receive()).letters.length, 1);
    await change(action);
    await assert.rejects(b.chat().accept(accept(sent.thread)), { code: 'INVALID_RECORD' });
    assert.equal((await b.chat().history(sent.thread)).length, 1);
  });
}

test('one surviving original suffices, and an accepted conversation is independent of withdrawal', async t => {
  const { a, b, change, sent, accept, flags, channels } = await paired(t);
  flags[0].offline = true;
  b.reopen([channels[1]]);
  assert.equal((await b.chat().receive()).letters.length, 1);
  assert.equal((await b.chat().accept(accept(sent.thread))).copies, 1);
  assert.equal((await a.chat().receive()).letters[0].kind, 'accept');
  flags[0].offline = false;
  // Use the reopened host to withdraw at the original source.
  const pub = createPublisher({ channel: channels[0], host: b.host, confirm: allow });
  const [question] = await b.chat().history(sent.thread);
  assert.equal((await pub.withdraw(question.basis.id)).status, 'withdrawn');
  await change('unchanged');
  assert.equal((await b.chat().say({ thread: sent.thread, text: '仍按原范围。' })).copies, 1);
  assert.equal((await a.chat().receive()).letters[0].kind, 'say');
  assert.equal((await a.chat().stop({ thread: sent.thread })).copies, 1);
  assert.equal((await b.chat().receive()).letters[0].kind, 'stop');
});

test('unavailable local posting journal neither acknowledges nor discards the unverified first question', async t => {
  const { a, b, ask } = await fixture(t);
  const { mid } = await a.chat().ask(ask);
  for (const allowsPost of [undefined, () => { throw new Error('unavailable'); }]) {
    const office = { ...b.office, allowsPost };
    const page = await b.chat(allow, { office }).receive();
    assert.equal(page.status, 'partial');
    assert.equal(page.letters.length, 0);
    assert.equal((await a.chat().status(mid)).status, 'stored');
  }
  assert.equal((await b.chat().receive()).letters.length, 1);
});
