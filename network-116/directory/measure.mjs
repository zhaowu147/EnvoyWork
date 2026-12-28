// Optional, isolated, synchronous sample. This is not an HTTP throughput test.
// Use public signing and directory APIs, with no fixtures inside the database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createOwner, signPost } from '../core/index.mjs';
import { openDirectory } from './index.mjs';

const size = Number(process.argv[2] ?? 110_000);
assert(Number.isSafeInteger(size) && size >= 1_000 && size <= 150_000);
const disk = process.argv[3] === '--disk';
assert(process.argv.length <= (disk ? 4 : 3));
const timings = {};
function sample(name, operation) {
  const start = performance.now();
  const result = operation();
  (timings[name] ??= []).push(performance.now() - start);
  return result;
}

function summarize(times) {
  times.sort((a, b) => a - b);
  const percentile = proportion => +times[Math.ceil(proportion * times.length) - 1].toFixed(3);
  return { calls: times.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}

const temporary = disk ? mkdtempSync(join(tmpdir(), 'ew116-measure-')) : null;
const path = disk ? join(temporary, 'sample.sqlite') : ':memory:';
const start = performance.now();
let directory;
try {
  directory = openDirectory({ path });
  let identity;
  let record;
  for (let i = 0; i < size; i++) {
    if (i % 20 === 0) identity = createOwner();
    const detail = `京都民宿 #${i} `;
    const filler = 'Synthetic text for a local search sample. '.repeat(50);
    const text = detail + filler.slice(0, 2048 - Buffer.byteLength(detail));
    record = signPost({
      action: 'publish', owner: identity.owner, id: String(i), version: 1,
      text, keywords: ['民泊運営', 'sample-' + i], audience: 'public', expiresAt: null, contact: false,
    }, identity.privateKey);
    assert.equal(sample('submit', () => directory.submit(record)).status, 'stored');
  }
  const seededMs = Math.round(performance.now() - start);
  const key = { owner: identity.owner, id: record.body.id };
  for (let i = 0; i < 100; i++) {
    assert.equal(sample('read', () => directory.read(key)).status, 'active');
    const hot = sample('hot', () => directory.search({ terms: ['民'] }));
    assert.equal(hot.records.length, 20);
    assert(hot.cursor);
    const next = sample('next', () => directory.search({ terms: ['民'], cursor: hot.cursor }));
    assert.equal(next.records.length, 20);
    assert.equal(sample('multi', () => directory.search({ terms: ['京都', '民泊'] })).records.length, 20);
    assert.equal(sample('none', () => directory.search({ terms: ['大阪'] })).records.length, 0);
  }
  const withdrawal = signPost({ ...key, action: 'withdraw', version: 2 }, identity.privateKey);
  assert.equal(sample('withdraw', () => directory.submit(withdrawal)).status, 'withdrawn');
  if (disk) {
    directory.close();
    directory = sample('reopen', () => openDirectory({ path }));
  }
  assert.equal(directory.read(key).status, 'withdrawn');
  console.log(JSON.stringify({
    node: process.version, storage: disk ? 'disk' : 'memory', size, bytesPerText: 2048, seededMs,
    fileBytes: disk ? statSync(path).size : null,
    rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
    durationsMs: Object.fromEntries(Object.entries(timings).map(([name, times]) => [name, summarize(times)])),
  }));
} finally {
  directory?.close();
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
