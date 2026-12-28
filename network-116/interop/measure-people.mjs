// Directories only. Exercise the production signing, storage and search APIs.
// No pre-built index, token-bucket bypass inside the server, or saved identities.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwner, signPost, verifyPost } from '../core/index.mjs';
import { newPeopleRequest } from '../core/people.mjs';
import { openDirectory } from '../directory/index.mjs';

const pageSize = 20;
const rounded = ms => +ms.toFixed(3);

function memory() {
  const { heapUsed, rss } = process.memoryUsage();
  return { heapUsed, rss };
}

function distribution(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = p => sorted.length ? rounded(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return { count: sorted.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}

function populate(directory, count) {
  const expected = new Map();
  for (let i = 0; i < count; i++) {
    const { owner, privateKey } = createOwner();
    const record = signPost({
      action: 'publish', owner, id: 'stay', version: 1, text: '在京都经营民宿',
      keywords: ['民泊運営'], audience: 'public', expiresAt: null, contact: false,
    }, privateKey);
    const receipt = directory.submit(record);
    assert.equal(receipt.status, 'stored');
    assert.equal(receipt.owner, owner);
    expected.set(owner, record.signature);
  }
  assert.equal(expected.size, count);
  return expected;
}

function measure(directory, expected) {
  const count = expected.size;
  const requests = new Set();
  const samples = [];
  let verification = 0;
  const start = performance.now();
  for (let offset = 0; offset < count; offset += pageSize) {
    const requestId = newPeopleRequest(directory.peopleEpoch);
    assert.ok(!requests.has(requestId));
    requests.add(requestId);
    const limit = Math.min(pageSize, count - offset);
    const input = { mode: 'people', requestId, must: [['民宿']], limit };
    const before = performance.now();
    const page = directory.search(input);
    const after = performance.now();
    samples.push(after - before);

    assert.equal(page.mode, 'people');
    assert.equal(page.requestId, requestId);
    assert.equal(page.records.length, limit);
    for (const record of page.records) {
      const { owner } = verifyPost(record);
      assert.equal(expected.get(owner), record.signature);
      assert.ok(expected.delete(owner));
    }
    verification += performance.now() - after;
  }
  assert.equal(expected.size, 0);
  return {
    batches: samples.length, covered: count - expected.size,
    firstMs: rounded(samples[0]), repeatMs: distribution(samples.slice(1)),
    verificationMs: rounded(verification), roundMs: rounded(performance.now() - start),
  };
}

function run(count) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-people-'));
  let directory;
  try {
    const before = memory();
    const start = performance.now();
    directory = openDirectory({ path: join(root, 'directory.sqlite') });
    const expected = populate(directory, count);
    const buildMs = rounded(performance.now() - start);
    const afterBuild = memory();
    const results = measure(directory, expected);
    const afterRound = memory();
    const diskBytes = readdirSync(root).reduce((total, file) => total + statSync(join(root, file)).size, 0);
    return {
      node: process.version, layer: 'directory', storage: 'disk', count, pageSize, buildMs, ...results,
      diskBytes, memoryBytes: { before, afterBuild, afterRound, peakRss: process.resourceUsage().maxRSS * 1024 },
    };
  } finally {
    try {
      directory?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const size = process.argv[2] ?? '10000';
if (process.argv.length > 3 || !/^(?:[1-9][0-9]{0,3}|10000)$/.test(size)) {
  console.error('Usage: node interop/measure-people.mjs [1..10000]');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(run(Number(size))));
  } catch (error) {
    const known = ['CAPACITY', 'UNAVAILABLE', 'INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT'];
    console.error(known.includes(error.code) ? error.code : 'MEASUREMENT_FAILED');
    process.exitCode = 1;
  }
}
