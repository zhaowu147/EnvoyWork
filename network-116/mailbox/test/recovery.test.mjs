import assert from 'node:assert/strict';
import test from 'node:test';
import { base, check, fixture, lifetime, locator, put, recipient, send, status } from './helpers.mjs';

const unavailable = { code: 'UNAVAILABLE', message: 'UNAVAILABLE' };

test('a blocked commit rolls back confirmation, counters and replay registration', t => {
  const disk = fixture(t, true);
  const server = disk.open();
  const box = recipient();
  box.reserve(server);
  const packet = box.packet();
  put(server, packet);
  const ack = box.control(server, 'ack', locator(packet));
  disk.inspect(db => {
    db.exec('BEGIN; SELECT * FROM meter');
    assert.throws(() => send(server, ack), unavailable);
    db.exec('ROLLBACK');
    const meter = db.prepare('SELECT bytes,controls FROM meter').get();
    assert.ok(meter.bytes > 0 && meter.controls === 1);
  });
  check(send(server, status(packet)), packet, 'stored');
  check(send(server, ack), packet, 'taken');
  assert.equal(disk.inspect(db => db.prepare('SELECT bytes FROM meter').get().bytes), 0);
});

test('corrupt packets and invalid confirmation evidence never receive a positive receipt', t => {
  const disk = fixture(t, true);
  const server = disk.open();
  const box = recipient();
  box.reserve(server);
  const stored = box.packet();
  const taken = box.packet();
  put(server, stored);
  put(server, taken);
  send(server, box.control(server, 'ack', locator(taken)));
  disk.inspect(db => {
    const change = db.prepare('UPDATE letters SET payload=? WHERE mid=?');
    change.run(JSON.stringify(box.packet({ mid: stored.mid })), stored.mid);
    change.run(JSON.stringify(box.control(server, 'ack', locator(stored))), taken.mid);
  });
  assert.throws(() => send(server, box.control(server, 'pull')), unavailable);
  for (const packet of [stored, taken]) {
    assert.throws(() => send(server, status(packet)), unavailable);
    assert.throws(() => put(server, packet), unavailable);
  }
});

test('a damaged signer or inconsistent meter cannot be silently replaced on reopen', t => {
  for (const change of [
    'UPDATE signer SET secret=zeroblob(48)',
    'UPDATE meter SET held=held+1',
  ]) {
    const disk = fixture(t, true);
    disk.open().close();
    disk.inspect(db => db.exec(change));
    assert.throws(() => disk.open(), unavailable);
  }
});

test('a refused delivery does not roll back expiry cleanup or issue a false acknowledgement', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const disk = fixture(t, true);
  const server = disk.open();
  const box = recipient();
  box.reserve(server);
  const old = box.packet();
  put(server, old);
  t.mock.timers.setTime(base + lifetime);
  assert.throws(() => put(server, box.packet()), { code: 'CONFLICT' });
  const count = disk.inspect(db => db.prepare('SELECT count(*) AS n FROM letters').get().n);
  assert.equal(count, 0);
  check(send(server, box.control(server, 'ack', locator(old))), old, 'missing');
});
