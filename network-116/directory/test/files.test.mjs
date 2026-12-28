import assert from 'node:assert/strict';
import {
  linkSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { author, diskFixture } from './helpers.mjs';

const unavailable = { code: 'UNAVAILABLE' };
const query = { terms: ['京都'] };

function foreignDatabase(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE legacy(value TEXT); INSERT INTO legacy VALUES ('synthetic')");
  } finally {
    db.close();
  }
  return readFileSync(path);
}

function signedPair() {
  const { key, post, withdraw } = author();
  return { key, post: post('京都民宿'), withdrawal: withdraw(2) };
}

test('opening an existing empty file or foreign database leaves its bytes intact', (t) => {
  const { path, open } = diskFixture(t);
  writeFileSync(path, '');
  assert.throws(() => open(), unavailable);
  assert.equal(readFileSync(path).length, 0);

  const original = foreignDatabase(path);
  assert.throws(() => open(), unavailable);
  assert.deepEqual(readFileSync(path), original);
});

test('a valid closed directory cannot be opened via symbolic or hard links', (t) => {
  const { path, open } = diskFixture(t);
  open().close();
  const original = readFileSync(path);
  symlinkSync(path, path + '.symbolic');
  assert.throws(() => open(path + '.symbolic'), unavailable);
  linkSync(path, path + '.hard');
  assert.throws(() => open(path + '.hard'), unavailable);
  assert.deepEqual(readFileSync(path), original);
});

test('an open handle rejects a replaced path and leaves the replacement intact', (t) => {
  const { path, open } = diskFixture(t);
  const { post } = signedPair();
  const original = foreignDatabase(path + '.foreign');
  const directory = open();
  renameSync(path, path + '.moved');
  renameSync(path + '.foreign', path);
  assert.throws(() => directory.submit(post), unavailable);
  directory.close();
  assert.deepEqual(readFileSync(path), original);
});

test('two handles see committed signatures and can retry each other’s writes', (t) => {
  const { open } = diskFixture(t);
  const { key, post, withdrawal } = signedPair();
  const first = open();
  const second = open();
  const stored = { ...key, status: 'stored', version: 1 };
  const withdrawn = { ...key, status: 'withdrawn', version: 2 };
  assert.deepEqual(first.submit(post), stored);
  assert.deepEqual(second.read(key), { status: 'active', record: post });
  assert.deepEqual(second.submit(post), stored);
  assert.deepEqual(second.search(query).records, [post]);

  assert.deepEqual(second.submit(withdrawal), withdrawn);
  assert.deepEqual(first.read(key), { status: 'withdrawn', record: withdrawal });
  assert.deepEqual(first.submit(withdrawal), withdrawn);
  assert.deepEqual(first.search(query).records, []);
});

test('a blocked withdrawal fails without a receipt and succeeds after lock release', (t) => {
  const { path, open } = diskFixture(t);
  const { key, post, withdrawal } = signedPair();
  const directory = open();
  directory.submit(post);
  const locker = new DatabaseSync(path);
  try {
    locker.exec('BEGIN IMMEDIATE');
    assert.throws(() => directory.submit(withdrawal), unavailable);
    locker.exec('ROLLBACK');
  } finally {
    locker.close();
  }
  assert.deepEqual(directory.read(key), { status: 'active', record: post });
  assert.deepEqual(directory.search(query).records, [post]);
  assert.deepEqual(directory.submit(withdrawal), { ...key, status: 'withdrawn', version: 2 });
  assert.deepEqual(directory.read(key), { status: 'withdrawn', record: withdrawal });
  assert.deepEqual(directory.search(query).records, []);
});

test('a damaged stored signature cannot produce a result or a retry receipt', t => {
  const { path, open } = diskFixture(t);
  const { key, post } = signedPair();
  const directory = open();
  directory.submit(post);
  const writer = new DatabaseSync(path);
  try {
    const replacement = { ...post, signature: signedPair().post.signature };
    writer.prepare('UPDATE entries SET payload=?').run(JSON.stringify(replacement));
  } finally {
    writer.close();
  }
  assert.throws(() => directory.read(key), unavailable);
  assert.throws(() => directory.search(query), unavailable);
  assert.throws(() => directory.submit(post), unavailable);
});

test('a different schema version and leftover side files are never initialized over', t => {
  const { path, open } = diskFixture(t);
  writeFileSync(path + '-journal', 'orphan');
  assert.throws(() => open(), unavailable);
  assert.equal(readFileSync(path + '-journal', 'utf8'), 'orphan');
  rmSync(path + '-journal');
  open().close();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA user_version=20');
  } finally {
    db.close();
  }
  const before = readFileSync(path);
  assert.throws(() => open(), unavailable);
  assert.deepEqual(readFileSync(path), before);
});
