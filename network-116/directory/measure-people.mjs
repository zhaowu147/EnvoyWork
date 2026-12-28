// Standalone local measurement using public APIs, fresh identities and one
// temporary SQLite file. No network traffic, prebuilt rows or saved queries.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../core/index.mjs';
import { newPeopleRequest } from '../core/people.mjs';
import { openDirectory } from './index.mjs';
import { openMeshIndex } from './mesh.mjs';

function publish(db, identity, id, text, pair) {
  const body = {
    action: 'publish', owner: identity.owner, id, version: 1, text,
    keywords: ['民泊運営', 'guest house'], audience: 'public', expiresAt: null, contact: false,
  };
  if (pair) body.pair = pair;
  const record = signPost(body, identity.privateKey);
  if (pair) db.merge({ record });
  else db.submit(record);
}

function request(db, term) {
  return { mode: 'people', requestId: newPeopleRequest(db.peopleEpoch), must: [[term]], limit: 20 };
}

function elapsed(start) {
  return +(performance.now() - start).toFixed(3);
}

function distribution(times) {
  times.sort((a, b) => a - b);
  const at = fraction => times[Math.ceil(times.length * fraction) - 1];
  return { count: times.length, p50: at(.5), p95: at(.95), p99: at(.99) };
}

function coverage(db, mesh) {
  const groups = mesh ? [
    pairId('https://a.example', 'https://b.example'),
    pairId('https://c.example', 'https://d.example'),
  ] : [];
  const totals = new Map(groups.map(pair => [pair, 0]));
  const start = performance.now();
  const remaining = new Set();
  for (let i = 0; i < 10_000; i++) {
    const identity = createOwner();
    remaining.add(identity.owner);
    const header = '京都民宿 #' + i + ' ';
    const text = header + 'Synthetic sample. '.repeat(120).slice(0, 2048 - Buffer.byteLength(header));
    publish(db, identity, 'inn', text, groups[i % 2]);
  }
  const seedMs = elapsed(start);
  const beforeMiB = Math.round(process.memoryUsage().rss / 2 ** 20);

  const warm = [];
  const retries = [];
  let firstMs;
  const roundStart = performance.now();
  for (let page = 0; page < 500; page++) {
    const input = request(db, '民宿');
    const begin = performance.now();
    const result = db.search(input);
    if (page === 0) firstMs = elapsed(begin);
    else warm.push(elapsed(begin));
    assert.equal(result.records.length, 20);
    for (const { body } of result.records) {
      assert.ok(remaining.delete(body.owner));
      if (mesh) totals.set(body.pair, totals.get(body.pair) + 1);
    }
    if (page % 10 === 0) {
      const retry = performance.now();
      const replay = db.search(input);
      retries.push(elapsed(retry));
      assert.ok(isDeepStrictEqual(replay, result));
    }
  }
  assert.equal(remaining.size, 0);
  if (mesh) assert.deepEqual([...totals.values()], [5000, 5000]);
  return {
    ...(mesh ? { perGroup: [...totals.values()] } : {}),
    seedMs, beforeMiB, firstMs, warmMs: distribution(warm), retryMs: distribution(retries),
    roundWithRetriesMs: elapsed(roundStart), unique: 10_000, pages: 500,
  };
}

function capacity(db) {
  let person;
  for (let i = 0; i < 16_384; i++) {
    if (i % 256 === 0) person = createOwner();
    publish(db, person, String(i), '民宿');
  }
  assert.equal(db.search(request(db, '民宿')).records.length, 20);
  const extra = createOwner();
  publish(db, extra, 'extra', '民宿');
  assert.throws(() => db.search(request(db, '民宿')), { code: 'CAPACITY' });
  const expanded = db.search({ ...request(db, '民宿'), owner: person.owner });
  assert.equal(expanded.records.length, 20);
  assert.ok(expanded.cursor);
  db.submit(signPost({
    action: 'withdraw', owner: extra.owner, id: 'extra', version: 2,
  }, extra.privateKey));
  assert.equal(db.search(request(db, '民宿')).records.length, 20);

  // JSON escaping exercises the byte budget before hitting the row count.
  const text = '字节' + '\0'.repeat(4090);
  for (let i = 0; i < 2800; i++) {
    if (i % 256 === 0) person = createOwner();
    publish(db, person, String(i), text);
  }
  assert.throws(() => db.search(request(db, '字节')), { code: 'CAPACITY' });
  return { rowsAccepted: 16_384, rowsRefused: 16_385, recovered: true, largeRecordsRefused: 2800 };
}

const option = process.argv[2];
assert(process.argv.length <= 3 && [undefined, '--capacity', '--mesh'].includes(option));
const root = mkdtempSync(join(tmpdir(), 'ew116-people-'));
const path = join(root, 'sample.sqlite');
let db;
try {
  db = option === '--mesh' ? openMeshIndex({ path }) : openDirectory({ path });
  const result = option === '--capacity' ? capacity(db) : coverage(db, option === '--mesh');
  console.log(JSON.stringify({
    node: process.version, ...result, fileBytes: statSync(path).size,
    rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20),
  }));
} finally {
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
