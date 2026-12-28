import assert from 'node:assert/strict';
import test from 'node:test';
import { openMailbox } from '../index.mjs';
import { base, check, fixture, lifetime, locator, put, recipient, send, status } from './helpers.mjs';

const unavailable = { code: 'UNAVAILABLE' };

test('usage is a local numeric snapshot, not a sweep, and rebuilds on reopen', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const disk = fixture(t, true);
  const service = disk.open();
  const box = recipient();
  box.reserve(service);
  const packet = box.packet();
  put(service, packet);
  put(service, packet);
  const snapshot = service.usage();
  assert.deepEqual(Object.keys(snapshot).sort(), [
    'boxes', 'bytes', 'controls', 'fileBytes', 'held', 'heldLimit', 'pending', 'reusableBytes', 'usedPageBytes',
  ]);
  assert.ok(Object.values(snapshot).every(value => Number.isSafeInteger(value) && value >= 0));
  assert.equal(snapshot.fileBytes, snapshot.reusableBytes + snapshot.usedPageBytes);
  assert.equal(snapshot.bytes, Buffer.byteLength(JSON.stringify(packet)));
  assert.ok(snapshot.heldLimit === 1024 && snapshot.held === 1 && snapshot.pending === 1);
  assert.ok(snapshot.boxes === 1 && snapshot.controls === 1);
  service.close();
  assert.throws(() => service.usage(), unavailable);
  const reopened = disk.open();
  assert.deepEqual(reopened.usage(), snapshot);
  t.mock.timers.setTime(base + lifetime);
  assert.deepEqual(reopened.usage(), snapshot);
  check(send(reopened, status(packet)), packet, 'missing');
  const cleaned = reopened.usage();
  assert.ok(!cleaned.held && !cleaned.pending && !cleaned.bytes && !cleaned.boxes && !cleaned.controls);
});

test('a failed commit rolls back the pending tally and the control nonce together', t => {
  const disk = fixture(t, true);
  const service = disk.open();
  const box = recipient();
  box.reserve(service);
  const packet = box.packet();
  put(service, packet);
  const ack = box.control(service, 'ack', locator(packet));
  const before = service.usage();
  disk.inspect(db => {
    db.exec('BEGIN; SELECT * FROM meter');
    assert.throws(() => send(service, ack), unavailable);
    db.exec('ROLLBACK');
  });
  assert.deepEqual(service.usage(), before);
  check(send(service, ack), packet, 'taken');
  check(send(service, ack), packet, 'taken');
  const after = service.usage();
  assert.ok(after.held === 1 && after.pending === 0 && after.bytes === 0);
  assert.equal(after.controls, before.controls + 1);
});

test('an external commit cannot produce a stale local usage report', t => {
  const disk = fixture(t, true);
  const first = disk.open();
  const other = disk.open();
  const box = recipient();
  box.reserve(other);
  put(other, box.packet());
  assert.throws(() => first.usage(), unavailable);
  other.close();
  first.close();
  assert.equal(disk.open().usage().pending, 1);
});

// Saturate a recipient while a different box has more than one full batch
// of earlier deadlines. The first hot minute is due, the others remain live.
for (const terminal of [false, true]) {
  const kind = terminal ? 'retained identifiers' : 'pending packets';
  test('a recipient blocked on ' + kind + ' shares the 64-item cleanup budget', t => {
    t.mock.timers.enable({ apis: ['Date'], now: base });
    const heldLimit = terminal ? 1024 : 4096;
    const service = openMailbox({ path: ':memory:', heldLimit });
    t.after(() => service.close());
    const earlier = recipient();
    const recipientBox = recipient();
    for (const box of [earlier, recipientBox]) box.reserve(service, base + lifetime + 86400_000);

    function fill(box, count, discard) {
      for (let n = 0; n < count; n++) {
        const packet = box.packet({}, 17);
        put(service, packet);
        if (discard) send(service, box.control(service, 'discard', locator(packet)));
        if ((n + 1) % 32 === 0) t.mock.timers.tick(60_000);
      }
    }
    fill(earlier, 96, false);
    const deadline = Date.now() + lifetime;
    fill(recipientBox, terminal ? 1024 : 256, terminal);
    assert.throws(() => put(service, recipientBox.packet()), { code: 'CAPACITY' });
    t.mock.timers.setTime(deadline);
    const before = service.usage();
    const packet = recipientBox.packet();
    check(put(service, packet), packet, 'stored');
    const after = service.usage();
    assert.equal(after.held, before.held - 64 + 1);
    assert.equal(after.pending, before.pending - (terminal ? 56 : 64) + 1);
    const pulled = send(service, recipientBox.control(service, 'pull'));
    assert.ok(pulled.packets.length && pulled.packets.every(item => item.at + lifetime > Date.now()));
    check(send(service, status(packet)), packet, 'stored');
  });
}
