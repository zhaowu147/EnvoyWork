// Serial mailbox benchmark. Only handle() is timed per operation.
// No HTTP, external configuration, or persistent identities.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../core/index.mjs';
import * as mail from '../core/mail.mjs';
import { openMailbox } from '../mailbox/index.mjs';

const rounded = n => +n.toFixed(3);

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = p => sorted.length ? rounded(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return { count: values.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}

function client(service, samples) {
  const { key } = service;
  const signer = core.createOwner();
  const box = signer.owner;
  const { x, privateKey } = mail.createEncryptionKey();

  function control(action, fields = {}) {
    return mail.signControl({
      action, box, key, at: Date.now(), nonce: mail.mailId(), ...fields,
    }, signer.privateKey);
  }

  function request(operation, input) {
    const digest = mail.hashMail(input);
    const earliest = Date.now();
    const start = performance.now();
    const signed = service.handle(input, '127.0.0.1');
    const elapsed = performance.now() - start;
    const receipt = mail.verifyReceipt(signed, key);
    assert.equal(receipt.key, key);
    assert.equal(receipt.request, digest);
    assert.ok(receipt.at >= earliest && receipt.at <= Date.now());
    (samples[operation] ??= []).push(elapsed);
    return receipt.result;
  }

  function reserve(until) {
    const result = request('reserve', control('reserve', { x, until }));
    assert.deepEqual(result, { state: 'reserved', box, x, until });
    return { v: 1, box, x, until, sites: [{ node: 'http://127.0.0.1', key }] };
  }

  return { reserve, control, request, privateKey };
}

function round(receiver, sender, recipient, reply, until) {
  const contact = receiver.reserve(until);
  const owner = recipient.owner;
  const id = mail.mailId();
  const { signature } = core.signPost({
    action: 'publish', owner, id, version: 1, audience: 'public',
    text: '合成译稿', keywords: ['翻译'], expiresAt: until, contact,
  }, recipient.privateKey);
  const mid = mail.mailId();
  const signed = mail.signLetter({
    kind: 'ask', from: sender.owner, to: owner, thread: mail.mailId(), mid, at: Date.now(),
    basis: { owner, id, version: 1, signature }, scope: '合成咨询', until,
    text: '合成信件'.repeat(250), reply,
  }, sender.privateKey);
  const packet = mail.sealLetter(signed, contact);
  const digest = mail.hashMail(packet);
  const refs = { box: contact.box, mid, digest };
  const deadline = packet.at + 2_592_000_000;
  const { request, control } = receiver;
  assert.deepEqual(request('put', { action: 'put', packet }), {
    state: 'stored', ...refs, until: deadline, proof: null,
  });
  const pulled = request('pull', control('pull'));
  assert.deepEqual(pulled, { state: 'items', packets: [packet] });
  assert.deepEqual(mail.openLetter(pulled.packets[0], receiver.privateKey), signed);

  // Verify that the exact recipient-signed proof survives a fresh status query.
  const ack = control('ack', { mid, digest });
  const expected = { state: 'taken', ...refs, until: deadline, proof: ack };
  assert.deepEqual(request('ack', ack), expected);
  const status = request('status', { action: 'status', ...refs });
  assert.deepEqual(status, expected);
  assert.deepEqual(mail.verifyControl(status.proof), ack.body);
  assert.deepEqual(request('cleanupPull', control('pull')), { state: 'items', packets: [] });
  return Buffer.byteLength(packet.ct, 'base64url');
}

function measure(rounds) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-mail-'));
  const samples = {};
  const completed = [];
  let ciphertextBytes = 0;
  let diskBytes;
  let service;
  try {
    service = openMailbox({ path: join(root, 'mail.sqlite') });
    const sender = core.createOwner();
    const recipient = core.createOwner();
    const receiver = client(service, samples);
    const until = Date.now() + 3_600_000;
    const reply = client(service, samples).reserve(until + rounds);
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      try {
        ciphertextBytes += round(receiver, sender, recipient, reply, until + i);
        completed.push(performance.now() - start);
      } catch {
        // A failed round may leave an outstanding packet. Do not count later
        // attempts against a contaminated queue or retry with a different ID.
        break;
      }
    }
    diskBytes = readdirSync(root).reduce((total, file) => total + statSync(join(root, file)).size, 0);
  } finally {
    try {
      service?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const failed = Number(completed.length < rounds);
  const attempted = completed.length + failed;
  return {
    node: process.version, layer: 'mailbox.handle', storage: 'disk', rounds, attempted, failed,
    skipped: rounds - attempted,
    failureRate: failed / attempted, roundMs: distribution(completed),
    handleMs: Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, distribution(times)])),
    ciphertextBytes, diskBytes, peakRssBytes: process.resourceUsage().maxRSS * 1024,
  };
}

const args = process.argv.slice(2);
if (args.length !== 1 || !/^(?:[1-9]|10)$/.test(args[0])) {
  console.error('Usage: node interop/measure-mail.mjs <1-10>');
  process.exitCode = 1;
} else {
  try {
    const result = measure(Number(args[0]));
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  } catch {
    console.error('Mailbox measurement unavailable.');
    process.exitCode = 1;
  }
}
