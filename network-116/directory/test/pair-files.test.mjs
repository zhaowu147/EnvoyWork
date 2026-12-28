import assert from 'node:assert/strict';
import { readFileSync, renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pairId } from '../../core/index.mjs';
import { author, diskFixture } from './helpers.mjs';

const pair = pairId('https://a.example', 'https://b.example');
const other = pairId('https://a.example', 'https://c.example');
const first = { lane: 'state', after: 0, limit: 32 };
const initial = { epoch: null, after: 0 };

test('single and paired files reject mismatched opens without changing bytes', (t) => {
  const { open, path, peer } = diskFixture(t, pair);
  const { post } = author();
  const single = open(path, {});
  single.submit(post('单目录'));
  single.close();
  const paired = open(peer);
  paired.submit(post('双目录', 1, { pair }));
  paired.close();

  for (const [file, options] of [[path, { pair }], [peer, {}], [peer, { pair: other }]]) {
    const before = readFileSync(file);
    assert.throws(() => open(file, options));
    assert.deepEqual(readFileSync(file), before);
  }
});

test('invalid group, lane, sequence, batch size and epoch never advance progress', (t) => {
  const { open } = diskFixture(t, pair);
  for (const invalid of [null, '', 42, 'a'.repeat(42), '/'.repeat(43), 'a'.repeat(44)]) {
    assert.throws(() => open(':memory:', { pair: invalid }));
  }
  const db = open();
  const epoch = 'external_epoch_1';
  const checkpoint = { lane: 'state', epoch, after: 7 };
  db.checkpoint(checkpoint);
  for (const lane of ['publish', '', null, 1]) {
    assert.throws(() => db.progress(lane));
    assert.throws(() => db.changes({ ...first, lane }));
    assert.throws(() => db.checkpoint({ ...checkpoint, lane }));
  }
  for (const after of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.throws(() => db.changes({ ...first, after }));
    assert.throws(() => db.checkpoint({ ...checkpoint, after }));
  }
  for (const limit of [0, 33, 1.5, '2', null]) {
    assert.throws(() => db.changes({ ...first, limit }));
  }
  for (const bad of ['', 'x'.repeat(15), 'x'.repeat(129), 'x'.repeat(16) + '/', 1]) {
    assert.throws(() => db.checkpoint({ ...checkpoint, epoch: bad }));
  }
  assert.deepEqual(db.progress('state'), { epoch, after: 7 });
  assert.deepEqual(db.progress('withdraw'), initial);
});

test('restart preserves local epoch, signed original and independent peer offsets', (t) => {
  const { open, peer } = diskFixture(t, pair);
  const local = open();
  const remote = open(peer);
  const { key, post } = author();
  const record = post('京都民宿', 1, { pair });
  local.submit(record);
  const page = local.changes(first);
  const { epoch } = remote.changes(first);
  assert.match(page.epoch, /^[A-Za-z0-9_-]{16,128}$/);
  assert.notEqual(page.epoch, epoch);
  assert.deepEqual(page.items, [{ record }]);
  assert.equal(local.changes({ ...first, lane: 'withdraw' }).epoch, page.epoch);
  for (const lane of ['state', 'withdraw']) assert.deepEqual(local.progress(lane), initial);
  local.checkpoint({ lane: 'state', epoch, after: 17 });
  local.checkpoint({ lane: 'withdraw', epoch, after: 4 });
  local.close();

  const resumed = open();
  assert.deepEqual(resumed.read(key), { status: 'active', record });
  assert.deepEqual(resumed.changes(first), page);
  assert.deepEqual(resumed.progress('state'), { epoch, after: 17 });
  assert.deepEqual(resumed.progress('withdraw'), { epoch, after: 4 });
  remote.close();
  renameSync(peer, peer + '.retired');
  const replacement = open(peer);
  const after = Number.MAX_SAFE_INTEGER;
  const fresh = replacement.changes({ ...first, after });
  assert.notEqual(fresh.epoch, epoch);
  assert.deepEqual(fresh, { epoch: fresh.epoch, lane: 'state', next: after, more: false, items: [] });
  resumed.checkpoint({ lane: 'state', epoch: fresh.epoch, after: 0 });
  resumed.close();

  const reset = open();
  assert.deepEqual(reset.progress('state'), { epoch: fresh.epoch, after: 0 });
  assert.deepEqual(reset.progress('withdraw'), { epoch, after: 4 });
  assert.deepEqual(reset.changes(first), page);
});

test('checkpoint under a competing write lock leaves durable progress unchanged', (t) => {
  const { path, open } = diskFixture(t, pair);
  const db = open();
  const before = { epoch: 'external_epoch_1', after: 3 };
  db.checkpoint({ lane: 'withdraw', ...before });
  const blocker = new DatabaseSync(path);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.throws(
      () => db.checkpoint({ lane: 'withdraw', epoch: before.epoch, after: 5 }),
      { code: 'UNAVAILABLE' },
    );
  } finally {
    blocker.close();
  }
  assert.deepEqual(db.progress('withdraw'), before);
  db.close();
  const resumed = open();
  assert.deepEqual(resumed.progress('withdraw'), before);
  resumed.checkpoint({ lane: 'withdraw', epoch: before.epoch, after: 5 });
  assert.deepEqual(resumed.progress('withdraw'), { epoch: before.epoch, after: 5 });
});
