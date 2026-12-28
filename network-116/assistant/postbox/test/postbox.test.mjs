import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { verifyLetter } from '../../../core/mail.mjs';
import { correspondents, fixture } from './helpers.mjs';

test('two sealed copies, one delivery, durable receipt and automatic cleanup of the returning site', async t => {
  const { a, b, sites, channels, letter, route } = await correspondents(t);
  const body = letter();
  assert.ok(same(verifyLetter(a.host.signLetter(body)), body));
  const packet = a.office.prepare(body, route);
  assert.deepEqual(Object.keys(packet).sort(), ['at', 'box', 'ct', 'enc', 'mid']);
  assert.ok(!JSON.stringify(packet).includes(body.text));
  assert.deepEqual(await a.office.send(packet, route), { status: 'stored', copies: 2 });
  const pulled = await b.office.pull();
  assert.equal(pulled.available, 2);
  assert.equal(pulled.packets.length, 1);
  assert.ok(same(pulled.packets[0], packet));
  assert.ok(same(b.office.open(packet), body));
  sites[1].flags.offline = true;
  b.reopen([channels[0]]);
  assert.ok(b.office.owns(route));
  const one = await b.office.pull();
  assert.equal(one.available, 1);
  assert.equal(one.total, 2);
  b.office.put('inbox', 0, { body: b.office.open(one.packets[0]) });
  assert.deepEqual(await b.office.ack(packet), { available: 1, total: 2 });
  assert.deepEqual(await a.office.status(packet, route), { status: 'taken', copies: 1 });
  sites[1].flags.offline = false;
  const restored = b.reopen();
  assert.ok(same(restored.get('inbox').value.body, body));
  assert.deepEqual(await restored.pull(), { packets: [], available: 2, total: 2 });
  assert.ok(sites[1].flags.calls.includes('ack'));
  assert.deepEqual(await a.office.status(packet, route), { status: 'taken', copies: 2 });
  assert.ok(same(restored.route(), route));
});

test('lost receipts only permit a status check, unavailability differs from an empty mailbox', async t => {
  const { a, b, sites, letter, route } = await correspondents(t);
  const packet = a.office.prepare(letter(), route);
  sites[1].flags.drop = true;
  assert.deepEqual(await a.office.send(packet, route), { status: 'stored', copies: 1 });
  sites[1].flags.drop = false;
  assert.deepEqual(await a.office.status(packet, route), { status: 'stored', copies: 2 });
  for (const { flags } of sites) {
    assert.equal(flags.calls.filter(kind => kind === 'put').length, 1);
    flags.offline = true;
  }
  assert.deepEqual(await b.office.pull(), { packets: [], available: 0, total: 2 });
  assert.deepEqual(await a.office.status(packet, route), { status: 'unknown', copies: 0 });
  await assert.rejects(b.office.reserve(Date.now() + 700_000), { code: 'UNAVAILABLE' });
  assert.ok(same(b.office.route(), route));
});

test('discard is distinct from pickup; a damaged or misaddressed packet never opens', async t => {
  const { a, b, letter, route } = await correspondents(t, 1);
  const body = letter();
  const packet = a.office.prepare(body, route);
  assert.throws(() => a.office.open(packet), { code: 'INVALID_RECORD' });
  assert.throws(() => b.office.open({ ...packet, at: packet.at - 1 }), { code: 'INVALID_RECORD' });
  const wrong = a.office.prepare({ ...body, to: a.office.owner }, route);
  assert.throws(() => b.office.open(wrong), { code: 'INVALID_RECORD' });
  assert.throws(() => b.host.signLetter(body), { code: 'INVALID_RECORD' });
  assert.throws(() => a.office.prepare({ ...body, reply: route }, route), { code: 'INVALID_RECORD' });
  await a.office.send(packet, route);
  await b.office.ack(packet, true);
  assert.deepEqual(await a.office.status(packet, route), { status: 'unknown', copies: 0 });
  assert.deepEqual(await b.office.pull(), { packets: [], available: 1, total: 1 });
});

test('no outside lookup, changed identity or service key may substitute for an authorized route', async t => {
  const { a, b, sites, channels, letter, route, until } = await correspondents(t, 1);
  const packet = a.office.prepare(letter(), route);
  const foreign = { ...route, sites: [{ node: channels[1].node, key: channels[1].mailKey }] };
  assert.ok(!b.office.owns(foreign));
  assert.ok(!b.office.owns({ ...route, until: until + 1 }));
  assert.ok(!b.office.owns(a.office.route()));
  assert.deepEqual(await a.office.send(packet, foreign), { status: 'unknown', copies: 0 });
  assert.equal(sites[1].flags.calls.length, 0);
  const original = channels[0].mailKey;
  channels[0].mailKey = channels[1].mailKey;
  assert.deepEqual(await a.office.send(packet, route), { status: 'unknown', copies: 0 });
  assert.equal(sites[0].flags.calls.filter(kind => kind === 'put').length, 0);
  b.reopen([channels[0]]);
  await assert.rejects(b.office.reserve(until), { code: 'CONFLICT' });
  channels[0].mailKey = original;
});

test('partial reservation records only the committed site and extends without rotating either key', async t => {
  const { user, until, sites } = fixture(t);
  const b = user('recipient');
  assert.equal(b.office.route(), null);
  sites[1].flags.offline = true;
  const first = await b.office.reserve(until);
  assert.equal(first.sites.length, 1);
  sites[1].flags.offline = false;
  const second = await b.reopen().reserve(until + 1000);
  assert.equal(second.sites.length, 2);
  assert.ok(first.box === second.box && first.x === second.x && b.office.owns(first));
  first.sites.length = 0;
  assert.equal(b.office.route().sites.length, 2);
});

test('expired routes stop new mail but do not prevent opening or acknowledging older packets', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { a, b, letter, route } = await correspondents(t, 1);
  const body = letter();
  const packet = a.office.prepare(body, route);
  await a.office.send(packet, route);
  t.mock.timers.tick(600_001);
  assert.equal(b.office.route(), null);
  await assert.rejects(a.office.send(packet, route), { code: 'INVALID_RECORD' });
  assert.equal((await b.office.pull()).packets.length, 1);
  assert.ok(same(b.office.open(packet), body));
  b.office.put('first', 0, { body });
  await b.office.ack(packet);
  assert.deepEqual(await a.office.status(packet, route), { status: 'taken', copies: 1 });
  t.mock.timers.tick(30 * 86_400_000);
  assert.deepEqual(await a.office.status(packet, route), { status: 'unknown', copies: 0 });
  assert.throws(() => b.office.open(packet), { code: 'INVALID_RECORD' });
});
