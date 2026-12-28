import assert from 'node:assert/strict';
import test from 'node:test';
import { createFinder } from '../../finder/index.mjs';
import { fixture, conflict } from './fixture.mjs';

for (const entry of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  test('fresh loopback discovery, offline ask, answer, follow-up and stop via ' + entry, async t => {
    const { a, b, ask, accept, channels, publish } = await fixture(t, entry);
    const page = await createFinder({ channel: channels[0] }).find({ terms: ['京都'] });
    assert.equal(page.status, 'found');
    b.close();
    const sent = await a.chat().ask({ ...ask, record: page.records[0] });
    assert.equal(sent.status, 'stored');
    assert.equal(sent.copies, 1);
    const { mid, thread } = sent;
    const follow = { thread, text: '限这份指南。' };
    await assert.rejects(a.chat().say(follow), conflict);
    b.reopen();
    const inbox = await b.chat().receive();
    assert.equal(inbox.status, 'received');
    assert.equal(inbox.letters.length, 1);
    assert.ok(inbox.letters[0].mid === mid);
    assert.equal((await a.chat().status(mid)).status, 'taken');
    assert.equal((await b.chat().receive()).status, 'empty');
    await assert.rejects(a.chat().say(follow), conflict);
    assert.equal((await b.chat().accept(accept(thread))).status, 'stored');
    await assert.rejects(a.chat().say(follow), conflict);
    assert.equal((await a.chat().receive()).letters[0].kind, 'accept');
    await publish(2, { contact: false });
    a.reopen();
    assert.equal((await a.chat().say(follow)).status, 'stored');
    assert.equal((await b.chat().receive()).letters[0].kind, 'say');
    assert.equal((await b.chat().stop({ thread })).status, 'stored');
    await assert.rejects(b.chat().say(follow), conflict);
    assert.equal((await a.chat().receive()).letters[0].kind, 'stop');
    await assert.rejects(a.chat().say(follow), conflict);
    for (const person of [a, b]) {
      assert.deepEqual((await person.chat().history(thread)).map(item => item.kind),
        ['ask', 'accept', 'say', 'stop']);
    }
  });
}
