import assert from 'node:assert/strict';
import test from 'node:test';
import { mailId } from '../../../core/mail.mjs';
import { fixture, allow, conflict } from './fixture.mjs';

test('consent is exact, a missing route is explicit, and changes during the preview cancel the ask', async t => {
  const { a, ask, user, flags, publish } = await fixture(t);
  await assert.rejects(user('new').chat().ask(ask), { code: 'UNSUPPORTED' });
  for (const authorize of [null, async () => 'yes', async p => { p.scope = 'other'; return true; }]) {
    assert.equal((await a.chat(authorize).ask(ask)).status, 'denied');
  }
  const authorize = async () => { await publish(2, { contact: false }); return true; };
  await assert.rejects(a.chat(authorize).ask(ask), { code: 'INVALID_RECORD' });
  assert.ok(flags.every(f => f.puts.length === 0));
});

test('a concurrent first question can commit only once, including after reopen', async t => {
  const { a, b, ask, flags } = await fixture(t);
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = a.chat(async () => { waiting.resolve(); await release.promise; return true; }).ask(ask);
  await waiting.promise;
  assert.equal((await a.chat().ask(ask)).status, 'stored');
  release.resolve();
  await assert.rejects(first, conflict);
  a.reopen();
  await assert.rejects(a.chat().ask(ask), conflict);
  assert.ok(flags.every(f => f.puts.length === 1));
  assert.equal((await b.chat().receive()).letters.length, 1);
});

test('only the identical ciphertext is retried, and a lost reply needs only status', async t => {
  const { a, b, ask, flags } = await fixture(t);
  for (const f of flags) f.skip = 'put';
  const first = await a.chat().ask(ask);
  assert.equal(first.status, 'unknown');
  a.reopen();
  assert.equal((await a.chat(async () => false).retry(first.mid)).status, 'denied');
  for (const f of flags) { f.skip = null; f.lose = 'put'; }
  assert.equal((await a.chat().retry(first.mid)).status, 'unknown');
  for (const f of flags) f.lose = null;
  const result = await a.chat().retry(first.mid);
  assert.equal(result.status, 'stored');
  assert.equal(result.copies, 2);
  assert.ok(result.mid === first.mid && result.thread === first.thread);
  assert.ok(flags.every(f => f.puts.length === 2));
  assert.equal(new Set(flags.flatMap(f => f.puts)).size, 1);
  assert.equal((await b.chat().receive()).letters.length, 1);
  assert.equal((await a.chat().retry(first.mid)).status, 'taken');
  assert.ok(flags.every(f => f.puts.length === 2));
});

test('both stores offline means unavailable, then one store suffices and reconnection clears the late copy', async t => {
  const { a, b, ask, flags } = await fixture(t);
  const { mid } = await a.chat().ask(ask);
  for (const f of flags) f.offline = true;
  assert.equal((await b.chat().receive()).status, 'unavailable');
  assert.equal((await a.chat().status(mid)).status, 'unknown');
  flags[0].offline = false;
  const one = await b.chat().receive();
  assert.equal(one.status, 'partial');
  assert.equal(one.available, 1);
  assert.equal(one.total, 2);
  assert.equal(one.letters.length, 1);
  assert.equal((await a.chat().status(mid)).copies, 1);
  b.reopen();
  flags[1].offline = false;
  assert.equal((await b.chat().receive()).letters.length, 0);
  const cleared = await a.chat().status(mid);
  assert.equal(cleared.status, 'taken');
  assert.equal(cleared.copies, 2);
});

test('durable write before acknowledgement, with recovery on either side of the commit', async t => {
  const { a, b, ask } = await fixture(t);
  const { mid, thread } = await a.chat().ask(ask);
  const fail = () => { throw Object.assign(new Error('write failed'), { code: 'CAPACITY' }); };
  const broken = { ...b.office, put: (id, ...args) =>
    id === 'chat_lookup_v1' ? b.office.put(id, ...args) : fail() };
  const before = await b.chat(allow, { office: broken }).receive();
  assert.equal(before.letters.length, 0);
  assert.equal(before.status, 'partial');
  assert.equal((await a.chat().status(mid)).status, 'stored');
  b.reopen();
  const after = await b.chat(allow, { office: { ...b.office, ack: fail } }).receive();
  assert.equal(after.letters.length, 1);
  assert.equal(after.status, 'partial');
  assert.equal((await a.chat().status(mid)).status, 'stored');
  b.reopen();
  assert.equal((await b.chat().receive()).letters.length, 0);
  assert.equal((await b.chat().history(thread)).length, 1);
  assert.equal((await a.chat().status(mid)).status, 'taken');
});

test('a valid signature cannot switch scope, basis, route, author or expiry; a late accept cannot reopen', async t => {
  const { a, b, ask, user, until, accept } = await fixture(t);
  const outsider = user('third');
  await outsider.office.reserve(until);
  const { thread } = await a.chat().ask(ask);
  const [question] = (await b.chat().receive()).letters;
  async function independent(person, changes) {
    const letter = {
      ...question, kind: 'accept', from: person.office.owner, to: a.office.owner,
      mid: mailId(), at: Date.now(), reply: person.office.route(), ...changes,
    };
    const packet = person.office.prepare(letter, question.reply);
    assert.equal((await person.office.send(packet, question.reply)).status, 'stored');
  }
  const route = b.office.route();
  for (const change of [
    { scope: '改变范围' }, { basis: { ...question.basis, version: 2 } }, { until },
    { reply: { ...route, sites: route.sites.slice(0, 1) } }, { kind: 'say' },
  ]) await independent(b, change);
  await independent(outsider, {});
  assert.equal((await a.chat().receive()).letters.length, 0);
  await assert.rejects(a.chat().say({ thread, text: '继续' }), conflict);
  await b.chat().accept(accept(thread));
  assert.equal((await a.chat().receive()).letters[0].kind, 'accept');
  await a.chat().stop({ thread });
  a.reopen();
  await independent(b, {});
  assert.equal((await a.chat().receive()).letters.length, 0);
  await assert.rejects(a.chat().say({ thread, text: '继续' }), conflict);
});

test('a local stop wins over concurrent approval and persists even when neither copy confirms', async t => {
  const { a, b, ask, accept, flags } = await fixture(t);
  const { thread } = await a.chat().ask(ask);
  await b.chat().receive();
  await b.chat().accept(accept(thread));
  await a.chat().receive();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const say = { thread, text: '继续' };
  const stale = a.chat(async () => { waiting.resolve(); await release.promise; return true; }).say(say);
  await waiting.promise;
  for (const f of flags) f.offline = true;
  const stop = await a.chat().stop({ thread });
  assert.equal(stop.status, 'unknown');
  release.resolve();
  await assert.rejects(stale, conflict);
  a.reopen();
  await assert.rejects(a.chat().say(say), conflict);
  for (const f of flags) f.offline = false;
  assert.equal((await a.chat().retry(stop.mid)).status, 'stored');
  assert.equal((await b.chat().receive()).letters[0].kind, 'stop');
});
