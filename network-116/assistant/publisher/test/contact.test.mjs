import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { verifyPost } from '../../../core/index.mjs';
import { fixture } from '../../postbox/test/helpers.mjs';
import { createPublisher } from '../index.mjs';
import { draft, service } from './support.mjs';

function setup(t) {
  const f = fixture(t);
  const user = f.user('author');
  const site = service(f.channels[0].node);
  Object.assign(site.channel, f.channels[0]);
  function publisher(confirm = () => true) {
    return createPublisher({ host: user.host, channel: site.channel, confirm });
  }
  return { ...f, ...site, author: user, publisher };
}

test('only a verified local commitment can be previewed and signed for first contact', async t => {
  const { publisher, author, user, submitted, until, channel } = setup(t);
  const own = await author.office.reserve(until);
  const other = await user('other').office.reserve(until);
  const previews = [];
  const api = publisher(p => { previews.push(p); return true; });
  for (const contact of [other, { ...own, until: until + 1 }, { ...own, x: other.x },
    { ...own, sites: [{ ...own.sites[0], node: 'https://different.test' }] }]) {
    await assert.rejects(api.publish({ ...draft, contact }), { code: 'INVALID_RECORD' });
  }
  assert.equal(previews.length, 0);
  assert.equal(submitted.length, 0);
  const result = await api.publish({ ...draft, contact: own });
  assert.equal(result.status, 'published');
  assert.ok(same(previews[0].contact, own) && same(submitted[0].body.contact, own));
  assert.match(previews[0].visibility, /mailbox route.*first question.*separate consent/);
  assert.equal(previews[0].retryUntil, until);
  assert.ok(previews[0].contactUntilLocal);
  assert.ok(previews[0].node === channel.node);
  author.office.close();
  assert.equal((await api.edit(result.id, draft)).status, 'published');
  assert.equal(previews[1].contact, false);
  assert.ok(same(previews[1].original.contact, own));
  assert.equal((await api.withdraw(result.id)).status, 'withdrawn');
});

test('English approval preserves the exact multilingual draft, local times and signed original', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2032, 1, 15, 13, 4, 5, 7) });
  const { publisher, author, until, submitted, channel } = setup(t);
  const input = {
    ...draft,
    text: '  京都の宿で朝食をご用意します。\n提供中文接待。Ask for the Cafe\u0301 menu. ☕  ',
    keywords: ['京都の宿', '中文接待', 'Cafe\u0301'],
    expiresAt: until + 120_374,
    contact: await author.office.reserve(until),
  };
  const original = structuredClone(input);
  let preview;
  const result = await publisher(p => { preview = p; return true; }).publish(input);
  assert.equal(result.status, 'published');
  assert.equal(submitted.length, 1);
  assert.equal(preview.operation, 'Publish a new post');
  assert.match(preview.directoryNotice, /selected directory.*does not confirm receipt at the other site/);
  assert.match(preview.retryPolicy, /one resend.*exact signed record.*previous state still matches/);
  assert.equal(preview.retryUntil, until);
  assert.equal(preview.contactUntilLocal, preview.retryUntilLocal);
  for (const [ms, label] of [[input.expiresAt, preview.expiresAtLocal], [until, preview.contactUntilLocal]]) {
    const date = new Date(ms);
    const offset = -date.getTimezoneOffset();
    const pad = value => String(value).padStart(2, '0');
    const sign = offset < 0 ? '-' : '+';
    const zone = 'GMT' + sign + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
    const fraction = String(date.getMilliseconds()).padStart(3, '0');
    assert.ok(label.startsWith(`${pad(date.getDate())} Feb 2032`));
    assert.ok(label.includes(`${time}.${fraction} `));
    // ICU can spell the zero offset either as GMT or as GMT+00:00.
    assert.ok(label.endsWith(zone) || (offset === 0 && label.endsWith(' GMT')));
  }
  const { record } = await channel.read({ owner: result.owner, id: result.id });
  author.reopen();
  const saved = await author.host.get(channel.node, result.id);
  assert.ok(same(record, submitted[0]) && same(record, saved.value.record));
  for (const value of [preview, verifyPost(record)]) {
    for (const key of Object.keys(original)) assert.ok(same(value[key], original[key]), key);
  }
});

test('a silent preview change, local service-key swap or lost capability blocks publication', async t => {
  const { author, publisher, until, channel, submitted } = setup(t);
  const contact = await author.office.reserve(until);
  const input = { ...draft, contact };
  const changed = publisher(preview => { preview.contact.until--; return true; });
  await assert.rejects(changed.publish(input), { code: 'PREVIEW_CHANGED' });
  const originalKey = channel.mailKey;
  const swapped = publisher(() => { channel.mailKey = contact.sites[1].key; return true; });
  await assert.rejects(swapped.publish(input), { code: 'INVALID_RECORD' });
  channel.mailKey = originalKey;
  const closed = publisher(() => { author.office.close(); return true; });
  await assert.rejects(closed.publish(input), { code: 'INVALID_RECORD' });
  assert.equal(submitted.length, 0);
  assert.equal((await publisher().publish(draft)).status, 'published');
});

test('explicit contact retry after reopen keeps exact original; expiry prevents retransmission', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { author, publisher, until, submitted, faults } = setup(t);
  const contact = await author.office.reserve(until);
  faults.before = () => { throw new Error('not sent'); };
  const pending = await publisher().publish({ ...draft, contact });
  assert.equal(pending.status, 'pending');
  author.reopen();
  delete faults.before;
  assert.equal((await publisher().resume(pending.id)).status, 'pending');
  assert.equal(submitted.length, 1);
  assert.equal((await publisher().resume(pending.id, { retry: true })).status, 'published');
  assert.ok(same(submitted[0], submitted[1]));
  faults.before = () => { throw new Error('not sent'); };
  const second = await publisher().publish({ ...draft, contact });
  t.mock.timers.tick(600_001);
  const expired = await publisher().resume(second.id, { retry: true });
  assert.equal(expired.reason, 'AUTH_EXPIRED');
  assert.equal(submitted.length, 3);
  delete faults.before;
  assert.equal((await publisher().withdraw(pending.id)).status, 'withdrawn');
});

test('a previously confirmed display-only operation cannot acquire a route on retry', async t => {
  const { publisher, author, until, faults, submitted } = setup(t);
  const contact = await author.office.reserve(until);
  faults.before = () => { throw new Error('interrupted'); };
  const first = await publisher().publish(draft);
  delete faults.before;
  await assert.rejects(publisher().resume(first.id, { retry: true, contact }), { code: 'INVALID_INPUT' });
  assert.equal((await publisher().resume(first.id, { retry: true })).status, 'published');
  assert.equal(submitted[1].body.contact, false);
  assert.equal((await publisher(() => false).edit(first.id, { ...draft, contact })).status, 'cancelled');
  assert.equal(submitted.length, 2);
});
