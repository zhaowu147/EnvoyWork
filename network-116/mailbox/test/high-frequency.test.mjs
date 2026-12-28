import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { openMailbox } from '../index.mjs';
import { base, check, locator, put, recipient, send, status } from './helpers.mjs';

const capacity = { code: 'CAPACITY' };

function disk(t) {
  const root = mkdtempSync(join(tmpdir(), 'ew-held-'));
  const path = join(root, 'mail.sqlite');
  let current;
  t.after(() => {
    current?.close();
    rmSync(root, { recursive: true, force: true });
  });
  function open(options) {
    current?.close();
    current = openMailbox({ path, ...options });
    return current;
  }
  return { root, open };
}

test('heldLimit accepts only explicit supported numbers or omission before opening files', t => {
  const { root, open } = disk(t);
  for (const heldLimit of [undefined, null, true, '4096', 0, 1023, 1025, 2048, 4097, NaN, Infinity]) {
    assert.throws(() => open({ heldLimit }), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => open({ existing: true, heldLimit: 4096 }), { code: 'UNAVAILABLE' });
  assert.equal(readdirSync(root).length, 0);
  const { key } = open({ heldLimit: 1024 });
  assert.throws(() => open({ heldLimit: 8192 }), { code: 'INVALID_INPUT' });
  assert.ok(open({ existing: true, heldLimit: 4096 }).key === key);
  assert.ok(open({ existing: true }).key === key);
});

function expanded(t) {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const server = openMailbox({ path: ':memory:', heldLimit: 4096 });
  t.after(() => server.close());
  const box = recipient();
  box.reserve(server);
  return { server, box };
}

test('expanded retention keeps the 32 per minute and 256 pending limits', t => {
  const { server, box } = expanded(t);
  for (let minute = 0; minute < 8; minute++) {
    for (let i = 0; i < 32; i++) {
      const packet = box.packet();
      check(put(server, packet), packet, 'stored');
    }
    assert.throws(() => put(server, box.packet(), 'other'), capacity);
    t.mock.timers.tick(60_000);
  }
  const [first] = send(server, box.control(server, 'pull')).packets;
  const next = box.packet();
  assert.throws(() => put(server, next), capacity);
  check(send(server, box.control(server, 'ack', locator(first))), first, 'taken');
  check(put(server, next), next, 'stored');
  assert.throws(() => put(server, box.packet()), capacity);
});

test('expanded retention keeps the 2 MiB pending ceiling independent of count', t => {
  const { server, box } = expanded(t);
  let bytes = 0;
  for (let i = 0; i < 64; i++) {
    if (i === 32) t.mock.timers.tick(60_000);
    const packet = box.packet({}, 32_768);
    bytes += Buffer.byteLength(JSON.stringify(packet));
    if (bytes > 2 * 1024 ** 2) {
      assert.ok(i > 32);
      assert.throws(() => put(server, packet), capacity);
      const [first] = send(server, box.control(server, 'pull')).packets;
      check(send(server, box.control(server, 'discard', locator(first))), first, 'discarded');
      check(put(server, packet), packet, 'stored');
      return;
    }
    check(put(server, packet), packet, 'stored');
  }
  assert.fail('expected the byte ceiling before 64 maximum-size packets');
});

test('downgrade preserves pending work, proofs and identity until expansion resumes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const { open } = disk(t);
  let server = open({ heldLimit: 1024 });
  const { key } = server;
  const box = recipient();
  box.reserve(server);
  for (let i = 0; i < 1024; i++) {
    const packet = box.packet({}, 17);
    check(put(server, packet), packet, 'stored');
    check(send(server, box.control(server, 'discard', locator(packet))), packet, 'discarded');
    if ((i + 1) % 32 === 0) t.mock.timers.tick(60_000);
  }
  const a = box.packet();
  const b = box.packet();
  const next = box.packet();
  assert.throws(() => put(server, a), capacity);
  server = open({ existing: true, heldLimit: 4096 });
  assert.ok(server.key === key);
  check(put(server, a), a, 'stored');
  check(put(server, b), b, 'stored');

  server = open({ existing: true });
  assert.ok(server.key === key);
  assert.throws(() => put(server, next), capacity);
  assert.ok(isDeepStrictEqual(send(server, box.control(server, 'pull')).packets, [a, b]));
  const ack = box.control(server, 'ack', locator(a));
  check(send(server, ack), a, 'taken');
  check(send(server, box.control(server, 'discard', locator(b))), b, 'discarded');
  assert.throws(() => put(server, next), capacity);

  for (const heldLimit of [1024, 4096]) {
    server = open({ existing: true, heldLimit });
    assert.ok(server.key === key);
    const result = send(server, status(a));
    check(result, a, 'taken');
    assert.ok(isDeepStrictEqual(result.proof, ack));
    check(put(server, a), a, 'taken');
    check(put(server, b), b, 'discarded');
    assert.equal(send(server, box.control(server, 'pull')).packets.length, 0);
  }
  check(put(server, next), next, 'stored');
  assert.ok(isDeepStrictEqual(send(server, box.control(server, 'pull')).packets, [next]));
});
