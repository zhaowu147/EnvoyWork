import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import {
  hashMail, mailId, openLetter, sealLetter, signLetter, verifyControl,
} from '../../core/mail.mjs';
import { base, check, fixture, locator, put, recipient, send, status } from './helpers.mjs';

const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const conflict = { code: 'CONFLICT', message: 'CONFLICT' };

test('two independent sites store the same sealed question and only clear their own confirmed copy', t => {
  const a = fixture(t, true);
  const b = fixture(t, true);
  let first = a.open();
  let second = b.open();
  const receiver = recipient();
  const sender = recipient();
  const from = createOwner();
  const to = createOwner();
  const until = Date.now() + 86400_000;
  for (const site of [first, second]) {
    receiver.reserve(site, until);
    sender.reserve(site, until);
  }
  const sites = [first, second].map((site, i) => ({ node: 'http://127.0.0.1:' + (8100 + i), key: site.key }));
  const route = party => ({ v: 1, sites, box: party.box, x: party.encryption.x, until });
  const pair = pairId(sites[0].node, sites[1].node);
  const post = signPost({
    action: 'publish', id: 'inn', owner: to.owner, version: 1, text: '民宿',
    keywords: [], contact: route(receiver), audience: 'public', expiresAt: null, pair,
  }, to.privateKey);
  const directory = openDirectory({ path: ':memory:', pair });
  t.after(() => directory.close());
  directory.submit(post);
  const basis = { owner: to.owner, id: 'inn', version: 1, signature: post.signature };
  const letter = signLetter({
    kind: 'ask', from: from.owner, to: to.owner, thread: mailId(), mid: mailId(), at: Date.now(),
    basis, scope: '试译', until, text: '合成测试问题', reply: route(sender),
  }, from.privateKey);
  const packet = sealLetter(letter, route(receiver));
  check(put(first, packet), packet, 'stored');
  second.handle({ action: 'put', packet }, 'synthetic');
  second.close();
  const items = send(first, receiver.control(first, 'pull'));
  assert.equal(items.packets.length, 1);
  const opened = openLetter(items.packets[0], receiver.encryption.privateKey);
  assert.ok(hashMail(opened) === hashMail(letter));
  const ack = receiver.control(first, 'ack', locator(packet));
  const taken = send(first, ack);
  check(taken, packet, 'taken');
  assert.ok(hashMail(taken.proof) === hashMail(ack));
  first.close();
  first = a.open();
  second = b.open();
  check(send(second, status(packet)), packet, 'stored');
  assert.throws(() => send(second, ack), invalid);
  const replay = put(first, packet);
  check(replay, packet, 'taken');
  assert.ok(verifyControl(replay.proof).key === first.key);
  assert.equal(send(first, receiver.control(first, 'pull')).packets.length, 0);
  check(send(second, receiver.control(second, 'ack', locator(packet))), packet, 'taken');
  const changes = directory.changes({ lane: 'state', after: 0, limit: 8 });
  assert.ok(hashMail(changes.items) === hashMail([{ record: post }]));
  assert.equal(directory.search({ terms: [receiver.box] }).records.length, 0);
  for (const file of [a, b]) {
    const rows = file.inspect(db => db.prepare('SELECT size,payload FROM letters').all());
    assert.ok(rows.length === 1 && rows[0].size === 0 && !rows[0].payload.includes(packet.ct));
  }
});

test('duplicate packets, changed digests and forged controls cannot alter the stored original', t => {
  const server = fixture(t).open();
  const box = recipient();
  const packet = box.packet();
  assert.throws(() => put(server, packet), conflict);
  box.reserve(server);
  check(put(server, packet), packet, 'stored');
  check(put(server, packet), packet, 'stored');
  const changed = box.packet({ mid: packet.mid });
  assert.throws(() => put(server, changed), conflict);
  assert.throws(() => send(server, status(changed)), conflict);
  assert.throws(() => send(server, box.control(server, 'ack', locator(changed))), conflict);
  const ack = box.control(server, 'ack', locator(packet));
  const fake = { ...ack, body: { ...ack.body, action: 'discard' } };
  assert.throws(() => send(server, fake), invalid);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 1);
  check(send(server, ack), packet, 'taken');
  check(send(server, ack), packet, 'taken');
  const discard = box.control(server, 'discard', locator(packet));
  const preserved = send(server, discard);
  assert.ok(preserved.state === 'taken' && hashMail(preserved.proof) === hashMail(ack));
});

test('discard is terminal, while an unknown confirmation has no proof or invented deadline', t => {
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  const packet = box.packet();
  check(send(server, box.control(server, 'ack', locator(packet))), packet, 'missing');
  check(send(server, status(packet)), packet, 'missing');
  check(put(server, packet), packet, 'stored');
  const discard = box.control(server, 'discard', locator(packet));
  check(send(server, discard), packet, 'discarded');
  check(put(server, packet), packet, 'discarded');
  check(send(server, box.control(server, 'ack', locator(packet))), packet, 'discarded');
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 0);
});

test('a repeated pull is rejected across restart and a nonce cannot switch purposes', t => {
  const file = fixture(t, true);
  let server = file.open();
  const box = recipient();
  box.reserve(server);
  const pull = box.control(server, 'pull');
  assert.equal(send(server, pull).packets.length, 0);
  server.close();
  server = file.open();
  const packet = box.packet();
  put(server, packet);
  assert.throws(() => send(server, pull), conflict);
  const reused = box.control(server, 'discard', { ...locator(packet), nonce: pull.body.nonce });
  assert.throws(() => send(server, reused), conflict);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 1);
});

test('lease renewal cannot change encryption key or shorten a prior commitment', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server, base + 200);
  box.reserve(server, base + 100);
  const other = recipient().encryption;
  const change = () => box.control(server, 'reserve', { x: other.x, until: base + 1000 });
  assert.throws(() => send(server, change()), conflict);
  t.mock.timers.tick(150);
  const packet = box.packet();
  check(put(server, packet), packet, 'stored');
  t.mock.timers.tick(50);
  assert.throws(() => put(server, box.packet()), conflict);
  assert.throws(() => send(server, change()), conflict);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 1);
  check(send(server, box.control(server, 'ack', locator(packet))), packet, 'taken');
  box.reserve(server, base + 1000);
  const next = box.packet();
  check(put(server, next), next, 'stored');
});

test('the same mid in two boxes has independent ownership and dispositions', t => {
  const server = fixture(t).open();
  const a = recipient();
  const b = recipient();
  a.reserve(server);
  b.reserve(server);
  const first = a.packet();
  const second = b.packet({ mid: first.mid });
  put(server, first);
  put(server, second);
  assert.throws(() => send(server, b.control(server, 'ack', locator(first))), conflict);
  check(send(server, a.control(server, 'discard', locator(first))), first, 'discarded');
  check(send(server, status(second)), second, 'stored');
  check(send(server, b.control(server, 'ack', locator(second))), second, 'taken');
  check(send(server, status(first)), first, 'discarded');
});
