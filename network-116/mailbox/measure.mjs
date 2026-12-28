// Optional, serial storage sample. Ciphertext bytes are synthetic, only the
// service boundary is timed. All control signatures and receipts are real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createOwner } from '../core/index.mjs';
import { createEncryptionKey, hashMail, mailId, signControl, verifyReceipt } from '../core/mail.mjs';
import { openMailbox } from './index.mjs';

const count = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(count) && count >= 100 && count <= 40_000 && count % 20 === 0);
const root = mkdtempSync(join(tmpdir(), 'ew116-mail-sample-'));
const path = join(root, 'sample.sqlite');
const timings = {};
let service;

function elapsed(start) {
  return +(performance.now() - start).toFixed(3);
}

function summarize(samples) {
  samples.sort((a, b) => a - b);
  const percentile = n => samples[Math.ceil(n * samples.length) - 1];
  return { calls: samples.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}

function handle(source, input) {
  const action = input.body?.action ?? input.action;
  const begin = performance.now();
  const signed = service.handle(input, source);
  (timings[action] ??= []).push(elapsed(begin));
  const body = verifyReceipt(signed, service.key);
  assert.ok(body.request === hashMail(input));
  return body.result;
}

function control(person, action, fields = {}) {
  return signControl({
    action, box: person.owner, key: service.key, at: Date.now(), nonce: mailId(), ...fields,
  }, person.privateKey);
}

try {
  const start = performance.now();
  service = openMailbox({ path });
  const key = service.key;
  const boxes = [];
  for (let i = 0; i < count / 20; i++) {
    const person = createOwner();
    const source = 'synthetic-' + i;
    const { x } = createEncryptionKey();
    const lease = control(person, 'reserve', { x, until: Date.now() + 3600_000 });
    assert.equal(handle(source, lease).state, 'reserved');
    const pending = new Map();
    for (let j = 0; j < 20; j++) {
      const packet = {
        box: person.owner, mid: mailId(), at: Date.now(),
        enc: randomBytes(32).toString('base64url'), ct: randomBytes(4096).toString('base64url'),
      };
      const receipt = handle(source, { action: 'put', packet });
      assert.ok(receipt.state === 'stored' && receipt.digest === hashMail(packet));
      pending.set(packet.mid, receipt.digest);
    }
    boxes.push({ person, source, pending });
  }
  const loadMs = elapsed(start);
  const storedBytes = statSync(path).size;
  service.close();
  const reopening = performance.now();
  service = openMailbox({ path });
  const reopenMs = elapsed(reopening);
  assert.ok(service.key === key);

  const drain = performance.now();
  for (const { person, source, pending } of boxes) {
    while (pending.size) {
      const { packets } = handle(source, control(person, 'pull'));
      assert.equal(packets.length, Math.min(8, pending.size));
      for (const packet of packets) {
        const { mid, box } = packet;
        const digest = hashMail(packet);
        assert.ok(pending.get(mid) === digest);
        const ack = control(person, 'ack', { mid, digest });
        const taken = handle(source, ack);
        assert.ok(taken.state === 'taken' && hashMail(taken.proof) === hashMail(ack));
        pending.delete(mid);
        if (pending.size === 0) {
          const status = handle(source, { action: 'status', box, mid, digest });
          assert.ok(status.state === 'taken' && hashMail(status.proof) === hashMail(ack));
        }
      }
    }
    assert.equal(handle(source, control(person, 'pull')).packets.length, 0);
  }
  console.log(JSON.stringify({
    node: process.version, count, boxes: boxes.length, bytesPerCipher: 4096,
    loadMs, storedBytes, reopenMs, drainMs: elapsed(drain),
    finalBytes: statSync(path).size, rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
    durationsMs: Object.fromEntries(Object.entries(timings).map(([name, values]) => [name, summarize(values)])),
  }));
} finally {
  service?.close();
  rmSync(root, { recursive: true, force: true });
}
