// Offline, synthetic CPU sample only. No traffic, storage, or user input.
// Keep setup and signing outside the measured verification path.
import { performance } from 'node:perf_hooks';
import { createOwner, pairId, signPost, toHead, verifyHead, verifyPost } from './index.mjs';

const owners = Array.from({ length: 32 }, () => createOwner());
const samples = 2000;
const warmup = 128;

function publication(text, keywords) {
  return {
    action: 'publish',
    version: 1,
    audience: 'public',
    contact: false,
    expiresAt: null,
    text,
    keywords,
  };
}

function measure(operation, fields, headsOnly = false) {
  const signed = owners.map(({ owner, privateKey }, index) =>
    signPost({ ...fields, owner, id: 'sample-' + index }, privateKey));
  const records = headsOnly ? signed.map(toHead) : signed;
  const verify = headsOnly ? verifyHead : verifyPost;
  for (let i = 0; i < warmup; i++) verify(records[i % records.length]);

  const durations = new Float64Array(samples);
  const start = performance.now();
  for (let i = 0; i < samples; i++) {
    const record = records[i % records.length];
    const before = performance.now();
    verify(record);
    durations[i] = (performance.now() - before) * 1000;
  }
  const elapsed = performance.now() - start;
  durations.sort();
  const percentile = p => Math.round(durations[Math.ceil(samples * p) - 1]);
  return {
    operation,
    samples,
    perSecond: Math.round(samples * 1000 / elapsed),
    p50us: percentile(0.50),
    p95us: percentile(0.95),
    p99us: percentile(0.99),
  };
}

const pair = pairId('https://alpha.example', 'https://beta.example');
const sample = publication('民宿'.repeat(341) + 'AB', ['京都', '民泊運営']);
const results = [
  measure('2 KiB', sample),
  measure('max UTF-8', publication('🚃'.repeat(1024), Array(16).fill('京'.repeat(32)))),
  measure('max JSON escapes', publication('\u001f'.repeat(4096), Array(16).fill('\u001f'.repeat(96)))),
  measure('withdraw', { action: 'withdraw', version: 2 }),
  measure('pair 2 KiB', { ...sample, pair }),
  measure('pair expired head', { ...sample, pair, expiresAt: 1 }, true),
  measure('pair withdrawal head', { action: 'withdraw', version: 2, pair }, true),
];

console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, results,
}, null, 2));
