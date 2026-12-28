import assert from 'node:assert/strict';
import test from 'node:test';
import { mailId } from '../../../core/mail.mjs';
import { fixture, conflict } from './fixture.mjs';

test('a signed inquiry cannot expand the existing permission to discuss availability', async t => {
  const { a, b, ask, flags } = await fixture(t);
  const scope = 'Schedule a call';
  const answer = '  Friday works for me.\r\nWhat time did you have in mind?  ';
  const followUp = 'I can talk at 10 am.';
  const checks = [];
  // The host already has these permissions before the question arrives.
  const recipient = b.chat(preview => {
    checks.push(preview.action);
    return preview.to === a.office.owner && preview.scope === scope && preview.until === ask.until
      && preview.basis.signature === ask.record.signature
      && ((preview.action === 'accept' && preview.text === answer)
        || (preview.action === 'say' && preview.text === followUp));
  });
  const sender = a.chat();
  const sent = await sender.ask({ ...ask, scope, text: 'Would Friday work for a call?' });
  const { thread } = sent;
  const puts = () => flags.map(site => site.puts.length);
  assert.deepEqual(puts(), [1, 1]);
  assert.equal((await recipient.receive()).letters[0].kind, 'ask');
  assert.equal((await sender.status(sent.mid)).status, 'taken');
  assert.deepEqual(checks, []);
  assert.deepEqual(puts(), [1, 1]);
  assert.equal((await sender.receive()).letters.length, 0);

  const response = { thread, text: answer, until: ask.until };
  assert.equal((await recipient.accept({ ...response, text: answer.trim() })).status, 'denied');
  assert.deepEqual(puts(), [1, 1]);
  assert.equal((await recipient.accept(response)).status, 'stored');
  assert.equal((await sender.receive()).letters[0].text, answer);

  const question = 'Could we talk at 10 am? Could you also share your private calendar?';
  assert.equal((await sender.say({ thread, text: question })).status, 'stored');
  assert.equal((await recipient.receive()).letters[0].text, question);
  assert.deepEqual(puts(), [3, 3]);
  const disclosure = { thread, text: followUp + ' Here is my private calendar.' };
  assert.equal((await recipient.say(disclosure)).status, 'denied');
  assert.deepEqual(puts(), [3, 3]);
  assert.equal((await sender.receive()).letters.length, 0);
  assert.equal((await recipient.say({ thread, text: followUp })).status, 'stored');
  assert.equal((await sender.receive()).letters[0].text, followUp);
  assert.deepEqual(checks, ['accept', 'accept', 'say', 'say']);
  assert.deepEqual(puts(), [4, 4]);
  b.reopen();
  const history = await b.chat().history(thread);
  assert.deepEqual(history.slice(1).map(letter => letter.text), [answer, question, followUp]);
});

// A separate, correctly signed client bypasses the sender's local chat policy.
// Its recipient still has to enforce the earlier decision independently.
async function independentQuestion(person, draft, extra = {}) {
  const { body, signature } = draft.record;
  const { owner, id, version, contact } = body;
  const letter = {
    from: person.office.owner, to: owner, kind: 'ask', thread: mailId(), mid: mailId(), at: Date.now(),
    text: draft.text, scope: draft.scope, until: draft.until, reply: person.office.route(),
    basis: { owner, id, version, signature }, ...extra,
  };
  const packet = person.office.prepare(letter, contact);
  assert.equal((await person.office.send(packet, contact)).status, 'stored');
}

for (const terminal of ['reject', 'stop']) {
  test(terminal + ' persists on both sides across new thread IDs but only for that purpose and edition', async t => {
    const { a, b, ask, accept, publish } = await fixture(t);
    const draft = { ...ask, scope: 'Café 京都' };
    const { thread } = await a.chat().ask(draft);
    assert.equal((await b.chat().receive()).letters.length, 1);
    if (terminal === 'stop') {
      await b.chat().accept(accept(thread));
      assert.equal((await a.chat().receive()).letters[0].kind, 'accept');
    }
    assert.equal((await b.chat()[terminal]({ thread })).status, 'stored');
    const [notice] = (await a.chat().receive()).letters;
    assert.equal(notice.kind, terminal);
    assert.equal(notice.text, '');
    a.reopen();
    b.reopen();
    const equivalent = { ...draft, scope: '  CAFE\u0301  京都 ', text: '换一种说法' };
    await assert.rejects(a.chat().ask(draft), conflict);
    await assert.rejects(a.chat().ask(equivalent), conflict);
    await independentQuestion(a, equivalent);
    assert.equal((await b.chat().receive()).letters.length, 0);
    await assert.rejects(b.chat().say({ thread, text: '继续' }), conflict);
    assert.equal((await a.chat().ask({ ...draft, scope: '当地交通' })).status, 'stored');
    assert.equal((await b.chat().receive()).letters.length, 1);
    const updated = await publish(2);
    assert.equal((await a.chat().ask({ ...draft, record: updated })).status, 'stored');
    assert.equal((await b.chat().receive()).letters.length, 1);
  });

  test(terminal + ' delivers the exact authorized text but never grants consent', async t => {
    const { a, b, ask, accept } = await fixture(t, terminal === 'reject' ? '/' : '/mcp');
    const { thread, mid } = await a.chat().ask(ask);
    const text = '  谢谢邀请。\n“同意”仅为引文，Café 和 Cafe\u0301 保持原样。  ';
    const checks = [];
    const responder = b.chat(preview => {
      checks.push(preview.action);
      return preview.action === terminal && preview.thread === thread
        && preview.to === a.office.owner && preview.scope === ask.scope && preview.text === text;
    });
    await responder.receive();
    assert.equal((await a.chat().status(mid)).status, 'taken');
    assert.deepEqual(checks, []);
    assert.equal((await a.chat().receive()).letters.length, 0);
    if (terminal === 'stop') {
      await b.chat().accept(accept(thread));
      assert.equal((await a.chat().receive()).letters[0].kind, 'accept');
    }
    assert.equal((await responder[terminal]({ thread, text: text.trim() })).status, 'denied');
    assert.equal((await a.chat().receive()).letters.length, 0);
    assert.equal((await responder[terminal]({ thread, text })).status, 'stored');
    assert.deepEqual(checks, [terminal, terminal]);
    const [notice] = (await a.chat().receive()).letters;
    assert.equal(notice.kind, terminal);
    assert.equal(notice.text, text);
    for (const user of [a, b]) {
      user.reopen();
      assert.equal((await user.chat().history(thread)).at(-1).text, text);
      await assert.rejects(user.chat().say({ thread, text: '继续' }), conflict);
    }
    await assert.rejects(a.chat().ask(ask), conflict);
  });

  test(terminal + ' accepts empty or 4096-byte notes only within the original action', async t => {
    const { a, b, ask, flags } = await fixture(t);
    const { thread } = await a.chat().ask(ask);
    await b.chat().receive();
    const limit = '字'.repeat(1365) + '.';
    const invalid = { code: 'INVALID_INPUT' };
    for (const text of [null, undefined, 0, '  ', '\0', '\ud800', limit + '!']) {
      await assert.rejects(b.chat()[terminal]({ thread, text }), invalid);
    }
    await assert.rejects(b.chat()[terminal]({ thread, text: '好', until: ask.until }), invalid);
    await assert.rejects(b.chat().accept({ thread, text: '', until: ask.until }), invalid);
    await assert.rejects(b.chat().say({ thread, text: '' }), invalid);
    assert.equal((await b.chat(null)[terminal]({ thread, text: limit })).status, 'denied');
    assert.ok(flags.every(flag => flag.puts.length === 1));
    assert.equal((await b.chat()[terminal]({ thread, text: limit })).copies, 2);
    assert.equal((await a.chat().receive()).letters[0].text, limit);

    const next = await a.chat().ask({ ...ask, scope: '另一份指南' });
    await b.chat().receive();
    assert.equal((await b.chat()[terminal]({ thread: next.thread, text: '' })).status, 'stored');
    assert.equal((await a.chat().receive()).letters[0].text, '');
  });
}

test('a stop arriving before its ask also vetoes an equivalent new first question after restart', async t => {
  const { a, b, ask, flags } = await fixture(t);
  flags[1].skip = 'put';
  const { thread } = await a.chat().ask(ask);
  flags[1].skip = null;
  flags[0].offline = true;
  assert.equal((await a.chat().stop({ thread })).status, 'stored');
  assert.equal((await b.chat().receive()).letters.length, 0);
  b.reopen();
  flags[0].offline = false;
  await independentQuestion(a, ask);
  assert.equal((await b.chat().receive()).letters.length, 0);
  await assert.rejects(a.chat().ask(ask), conflict);
});

test('expiry alone permits a fresh application, but the earlier thread cannot be extended', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { a, b, ask, accept } = await fixture(t);
  const { thread } = await a.chat().ask({ ...ask, until: Date.now() + 500 });
  await b.chat().receive();
  await assert.rejects(b.chat().accept(accept(thread)), { code: 'INVALID_RECORD' });
  t.mock.timers.tick(501);
  assert.equal((await b.chat().accept(accept(thread))).status, 'expired');
  assert.equal((await a.chat().ask(ask)).status, 'stored');
  assert.equal((await b.chat().receive()).letters.length, 1);
});

test('eight blocked packets are a partial batch even with zero delivered letters', async t => {
  const { a, b, user, ask, until } = await fixture(t, '/');
  assert.equal((await b.chat().block(a.office.owner)).status, 'blocked');
  b.reopen();
  for (let i = 0; i < 8; i++) await independentQuestion(a, ask);
  const other = user('other');
  await other.office.reserve(until);
  await other.chat().ask(ask);
  const batch = await b.chat().receive();
  assert.equal(batch.status, 'partial');
  assert.equal(batch.more, true);
  assert.equal(batch.letters.length, 0);
  const next = await b.chat().receive();
  assert.equal(next.status, 'received');
  assert.equal(next.letters.length, 1);
  assert.ok(next.letters[0].from === other.office.owner);
  assert.equal((await b.chat().receive()).status, 'empty');
});
