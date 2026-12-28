import assert from 'node:assert/strict';
import test from 'node:test';
import { base, check, fixture, locator, put, recipient, send, status } from './helpers.mjs';

const capacity = { code: 'CAPACITY', message: 'CAPACITY' };

test('source delivery limit leaves independent status, pull and cleanup capacity', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  const first = box.packet();
  for (let i = 0; i < 240; i++) put(server, first);
  const next = box.packet();
  assert.throws(() => put(server, next), capacity);
  check(send(server, status(first)), first, 'stored');
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 1);
  check(send(server, box.control(server, 'ack', locator(first))), first, 'taken');
  check(put(server, next, 'other'), next, 'stored');
  t.mock.timers.tick(60_000);
  check(put(server, next), next, 'stored');
});

test('per-box admission survives restart, while a full queue still drains in batches of eight', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const disk = fixture(t, true);
  let server = disk.open();
  const box = recipient();
  box.reserve(server);
  const packets = [];
  for (let minute = 0; minute < 8; minute++) {
    for (let i = 0; i < 32; i++) {
      const packet = box.packet();
      packets.push(packet);
      put(server, packet);
    }
    if (minute === 0) {
      server.close();
      server = disk.open();
      assert.throws(() => put(server, box.packet(), 'other'), capacity);
    }
    t.mock.timers.tick(60_000);
  }
  const next = box.packet();
  assert.throws(() => put(server, next), capacity);
  const batch = send(server, box.control(server, 'pull'));
  assert.equal(batch.packets.length, 8);
  assert.ok(batch.packets.every((packet, i) => packet.mid === packets[i].mid));
  send(server, box.control(server, 'discard', locator(packets[0])));
  check(put(server, next), next, 'stored');
  const remaining = send(server, box.control(server, 'pull'));
  assert.ok(remaining.packets.every((packet, i) => packet.mid === packets[i + 1].mid));
});

test('maximum-size packets hit the byte ceiling and release it on confirmation', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  const packets = [];
  let bytes = 0;
  const next = () => box.packet({}, 32_768);
  let packet = next();
  while (bytes + Buffer.byteLength(JSON.stringify(packet)) <= 2 * 1024 ** 2) {
    put(server, packet);
    packets.push(packet);
    bytes += Buffer.byteLength(JSON.stringify(packet));
    if (packets.length === 32) t.mock.timers.tick(60_000);
    packet = next();
  }
  assert.ok(packets.length > 32 && packets.length < 64);
  assert.throws(() => put(server, packet), capacity);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 8);
  send(server, box.control(server, 'ack', locator(packets[0])));
  check(put(server, packet), packet, 'stored');
});

test('terminal states consume identifier quota until their original deadline', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  for (let i = 0; i < 1024; i++) {
    if (i && i % 32 === 0) t.mock.timers.tick(60_000);
    const packet = box.packet({}, 17);
    put(server, packet);
    send(server, box.control(server, 'discard', locator(packet)));
  }
  t.mock.timers.tick(60_000);
  assert.throws(() => put(server, box.packet()), capacity);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 0);
  t.mock.timers.setTime(base + 30 * 86400_000);
  box.reserve(server);
  const next = box.packet();
  check(put(server, next), next, 'stored');
});

test('invalid source, oversize packet and extra fields cannot enter the store', t => {
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  const invalid = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
  const packet = box.packet();
  for (const source of [null, '', ' ', 'a\0b', 'X'.repeat(257)]) {
    assert.throws(() => put(server, packet, source), invalid);
  }
  assert.throws(() => put(server, box.packet({}, 32_769)), invalid);
  assert.throws(() => put(server, { ...packet, text: 'extra' }), invalid);
  check(send(server, status(packet)), packet, 'missing');
});
