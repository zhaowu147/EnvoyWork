// Optional local volume check, deliberately outside the runtime and unit suite.
// One fresh paired store. Issue a real signature and commit each row through
// submit(). No seeding counters, changing quotas or touching an existing file.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairId } from '../core/index.mjs';
import { openDirectory } from './index.mjs';
import { author } from './test/helpers.mjs';

const pair = pairId('http://127.0.0.1:12001', 'http://127.0.0.1:12002');
const start = performance.now();
const warning = 105_000;
const pause = 127_500;
const capacity = { code: 'CAPACITY' };

function exercise(path) {
  const local = author('original', pair);
  const remote = author('remote', pair);
  const next = author('next', pair);
  const candidate = next.post('合成');
  let db = openDirectory({ path, pair, storeGuard: true });
  try {
    const original = local.post('合成');
    db.submit(original);
    let writer;
    for (let i = 1; i < pause; i++) {
      if (i % 250 === 1) writer = author('sample', pair);
      db.submit(writer.post('合成', 1, { id: String(i) }));
      if (i + 1 === warning - 1) assert.equal(db.usage().level, 'ok');
      if (i + 1 === warning || i + 1 === pause - 1) assert.equal(db.usage().level, 'warning');
    }
    const filled = db.usage();
    assert.equal(filled.level, 'paused');
    assert.equal(filled.active, pause);
    assert.throws(() => db.submit(candidate), capacity);
    assert.equal(db.read(next.key).status, 'missing');
    db.close();

    db = openDirectory({ path, pair, storeGuard: true, existing: true });
    assert.equal(db.usage().level, 'paused');
    assert.throws(() => db.submit(candidate), capacity);
    assert.throws(() => db.submit({ ...candidate, signature: original.signature }), { code: 'INVALID_RECORD' });
    assert.throws(() => db.submit(next.post('跳版', 2)), { code: 'CONFLICT' });
    assert.equal(db.submit(original).status, 'stored');
    assert.equal(db.submit(local.post('改版', 2)).version, 2);
    db.merge({ record: remote.post('增量') });
    assert.equal(db.read(remote.key).status, 'active');
    assert.equal(db.usage().active, pause + 1);
    assert.equal(db.submit(local.withdraw(3)).status, 'withdrawn');
    assert.throws(() => db.submit(candidate), capacity);
    db.merge({ record: remote.withdraw(2) });
    assert.equal(db.usage().level, 'warning');
    assert.equal(db.submit(candidate).status, 'stored');
    assert.equal(db.usage().level, 'paused');
    db.close();

    db = openDirectory({ path, pair, existing: true });
    assert.equal(db.submit(next.post('回退', 1, { id: 'other' })).status, 'stored');
    assert.equal(db.read(local.key).status, 'withdrawn');
    assert.equal(db.read(remote.key).status, 'withdrawn');
    return { activeAtPause: filled.active, fileBytes: filled.pageCount * filled.pageSize,
      activeAfterRollback: db.usage().active, retainedAfterRollback: db.usage().retained };
  } finally {
    db.close();
  }
}

function run() {
  const root = mkdtempSync(join(tmpdir(), 'ew116-volume-'));
  try {
    return exercise(join(root, 'catalog.sqlite'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  const results = run();
  console.log(JSON.stringify({ ...results, elapsedMs: Math.round(performance.now() - start),
    peakRssKiB: process.resourceUsage().maxRSS }));
} catch (error) {
  console.error(error.code === 'ERR_ASSERTION' ? 'GUARD_CHECK_FAILED' : 'GUARD_RUN_FAILED');
  process.exitCode = 1;
}
