import assert from 'node:assert/strict';
import test from 'node:test';
import { base, check, fixture, lifetime, locator, put, recipient, send, status } from './helpers.mjs';

const invalid = { code: 'INVALID_RECORD' };

test('initial delivery and signed controls share both inclusive time boundaries', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = fixture(t).open();
  const box = recipient();
  box.reserve(server);
  for (const offset of [-120_001, 30_001]) {
    const time = { at: base + offset };
    assert.throws(() => send(server, box.control(server, 'pull', time)), invalid);
    assert.throws(() => put(server, box.packet(time)), invalid);
  }
  for (const offset of [-120_000, 30_000]) {
    const time = { at: base + offset };
    const packet = box.packet(time);
    check(put(server, packet), packet, 'stored');
    assert.equal(send(server, box.control(server, 'pull', time)).state, 'items');
  }
});

test('the same deadline survives late storage, retries, restart and a backward clock step', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const file = fixture(t, true);
  let server = file.open();
  const box = recipient();
  box.reserve(server, base + 1);
  const packet = box.packet({ at: base - 120_000 });
  const deadline = packet.at + lifetime;
  check(put(server, packet), packet, 'stored');
  t.mock.timers.setTime(deadline - 1);
  check(put(server, packet), packet, 'stored');
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 1);
  t.mock.timers.tick(1);
  check(send(server, status(packet)), packet, 'missing');
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 0);
  assert.throws(() => put(server, packet), invalid);
  server.close();
  t.mock.timers.setTime(base);
  server = file.open();
  check(send(server, status(packet)), packet, 'missing');
  assert.throws(() => put(server, packet), invalid);
  const remaining = file.inspect(db => db.prepare('SELECT count(*) AS n FROM letters').get().n);
  assert.equal(remaining, 0);
});

test('expiration is enforced beyond the cleanup batch, even after restart and clock rollback', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const file = fixture(t, true);
  let server = file.open();
  const box = recipient();
  box.reserve(server);
  const packets = [];
  for (let minute = 0; minute < 7; minute++) {
    for (let i = 0; i < 32; i++) {
      const packet = box.packet();
      packets.push(packet);
      put(server, packet);
    }
    t.mock.timers.tick(60_000);
  }
  t.mock.timers.setTime(packets.at(-1).at + lifetime);
  assert.equal(send(server, box.control(server, 'pull')).packets.length, 0);
  const waiting = file.inspect(db => db.prepare('SELECT count(*) AS n FROM letters').get().n);
  assert.ok(waiting > 128);
  server.close();
  t.mock.timers.setTime(base);
  server = file.open();
  check(send(server, status(packets.at(-1))), packets.at(-1), 'missing');
  assert.throws(() => put(server, packets.at(-1)), invalid);
});

test('an idle mailbox cleans expired packets and proofs without another handle call', t => {
  let now = base;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = fixture(t, true);
  const server = file.open();
  const box = recipient();
  box.reserve(server);
  const stored = box.packet();
  const taken = box.packet();
  put(server, stored);
  put(server, taken);
  send(server, box.control(server, 'ack', locator(taken)));
  const counts = () => file.inspect(db => {
    const { held, boxes, bytes, controls } = db.prepare('SELECT * FROM meter').get();
    return [held, boxes, bytes, controls];
  });
  assert.equal(counts()[0], 2);
  now += lifetime;
  t.mock.timers.tick(15_000);
  assert.deepEqual(counts(), [0, 0, 0, 0]);
  server.close();
  t.mock.timers.tick(15_000);
});

test('maintenance accelerates after a full batch and does not run after close', t => {
  let now = base;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = fixture(t, true);
  const server = file.open();
  const box = recipient();
  box.reserve(server);
  for (let i = 0; i < 130; i++) {
    if (i && i % 32 === 0) now += 60_000;
    put(server, box.packet());
  }
  const remaining = () => file.inspect(db => db.prepare('SELECT count(*) AS n FROM letters').get().n);
  now += lifetime;
  t.mock.timers.tick(15_000);
  assert.equal(remaining(), 66);
  t.mock.timers.tick(250);
  assert.equal(remaining(), 2);
  server.close();
  t.mock.timers.tick(15_000);
  assert.equal(remaining(), 2);
  file.open();
  assert.equal(remaining(), 0);
});
