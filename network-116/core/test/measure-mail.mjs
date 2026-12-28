// Pure CPU samples with fresh in-memory identities. Print aggregate timings only.
import { performance } from 'node:perf_hooks';
import { createOwner, signPost } from '../index.mjs';
import {
  checkMail, createEncryptionKey, hashMail, mailId, openLetter, sealLetter,
  signControl, signLetter, signReceipt, verifyReceipt,
} from '../mail.mjs';

function measure(operation, samples, run) {
  for (let i = 0; i < 20; i++) run();
  const durations = new Float64Array(samples);
  const start = performance.now();
  for (let i = 0; i < samples; i++) {
    const before = performance.now();
    run();
    durations[i] = (performance.now() - before) * 1000;
  }
  const perSecond = Math.round(1000 * samples / (performance.now() - start));
  durations.sort();
  const at = p => Math.round(durations[Math.ceil(samples * p) - 1]);
  return { operation, samples, perSecond, p50us: at(.5), p95us: at(.95), p99us: at(.99) };
}

const author = createOwner();
const sender = createOwner();
const reader = createOwner();
const server = createOwner();
const opener = createEncryptionKey();
const sites = [{ node: 'http://127.0.0.1:4321', key: server.owner }];
const at = Date.now();
const until = at + 60_000;
const route = { v: 1, box: reader.owner, x: opener.x, sites, until };
const reply = { ...route, box: createOwner().owner, x: createEncryptionKey().x };
const post = signPost({
  owner: author.owner, action: 'publish', id: 'p', version: 1, audience: 'public',
  expiresAt: null, contact: route, text: 'T', keywords: [],
}, author.privateKey);
const basis = { owner: author.owner, id: 'p', version: 1, signature: post.signature };

function roundTrip(text) {
  const letter = {
    kind: 'ask', from: sender.owner, to: author.owner, at, until, basis, scope: 'Q', text, reply,
  };
  return () => {
    const signed = signLetter({ ...letter, thread: mailId(), mid: mailId() }, sender.privateKey);
    const packet = sealLetter(signed, route);
    const opened = openLetter(packet, opener.privateKey);
    if (signed.signature !== opened.signature) throw new Error('INVALID_RECORD');
  };
}

// The service only processes opaque packets. Use the full wire size for this sample.
const packets = Array.from({ length: 8 }, () => ({
  box: route.box, mid: mailId(), at, enc: createEncryptionKey().x, ct: Buffer.alloc(32768).toString('base64url'),
}));
function pull() {
  const key = server.owner;
  const control = signControl({
    action: 'pull', box: route.box, key, at, nonce: mailId(),
  }, reader.privateKey);
  const request = hashMail(checkMail(control));
  const receipt = signReceipt({ key, at, request, result: { state: 'items', packets } }, server.privateKey);
  if (verifyReceipt(receipt, key).request !== request) throw new Error('INVALID_RECORD');
}

const results = [
  measure('sign/seal/open 4 KiB text', 1000, roundTrip('x'.repeat(4096))),
  measure('sign/seal/open maximum escaping', 1000, roundTrip('\u001f'.repeat(4096))),
  measure('pull control and receipt, 8 x 32 KiB', 100, pull),
];
console.log(JSON.stringify({ node: process.version, arch: process.arch, results }));
