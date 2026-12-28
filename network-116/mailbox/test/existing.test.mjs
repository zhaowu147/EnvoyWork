import assert from 'node:assert/strict';
import {
  chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import url from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { openMailbox } from '../index.mjs';
import { check, locator, put, recipient, send, status } from './helpers.mjs';

function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), 'ew-existing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function unavailable(path) {
  assert.throws(() => openMailbox({ path, existing: true }).close(), { code: 'UNAVAILABLE' });
}

test('existing requires a physical mailbox and never initializes missing or empty files', t => {
  const root = temporaryDirectory(t);
  const path = join(root, 'mail.sqlite');
  unavailable(':memory:');
  unavailable(path);
  assert.deepEqual(readdirSync(root), []);
  for (const content of ['', 'not a database']) {
    writeFileSync(path, content, { mode: 0o600 });
    unavailable(path);
    assert.ok(readFileSync(path, 'utf8') === content);
  }
  assert.deepEqual(readdirSync(root), ['mail.sqlite']);
});

test('a file lost after inspection is never recreated by SQLite', t => {
  const root = temporaryDirectory(t);
  const path = join(root, 'mail.sqlite');
  const saved = join(root, 'saved.sqlite');
  const first = openMailbox({ path });
  first.close();
  // Move only our fixture while the checked path becomes a SQLite URI.
  // Run the real database open and restore the builtin before yielding.
  const original = url.pathToFileURL;
  try {
    url.pathToFileURL = (value, options) => {
      if (value === path) renameSync(path, saved);
      return original(value, options);
    };
    syncBuiltinESMExports();
    unavailable(path);
  } finally {
    url.pathToFileURL = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(root), ['saved.sqlite']);
  const reopened = openMailbox({ path: saved, existing: true });
  reopened.close();
  assert.ok(reopened.key === first.key);
});

test('existing never replaces a missing signing identity or relaxes permissions', t => {
  const path = join(temporaryDirectory(t), 'mail.sqlite');
  openMailbox({ path, existing: false }).close();
  chmodSync(path, 0o644);
  unavailable(path);
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec('DELETE FROM signer');
  } finally {
    db.close();
  }
  const before = readFileSync(path);
  unavailable(path);
  assert.ok(readFileSync(path).equals(before));
});

test('existing reopens the exact path with the same key, lease and signed acknowledgement', t => {
  const path = join(temporaryDirectory(t), '信箱 #1?%20.sqlite');
  const box = recipient();
  const packet = box.packet();
  const first = openMailbox({ path });
  const ack = box.control(first, 'ack', locator(packet));
  try {
    box.reserve(first);
    check(put(first, packet), packet, 'stored');
    check(send(first, ack), packet, 'taken');
  } finally {
    first.close();
  }
  const reopened = openMailbox({ path, existing: true });
  try {
    assert.ok(reopened.key === first.key);
    const result = send(reopened, status(packet));
    check(result, packet, 'taken');
    assert.ok(isDeepStrictEqual(result.proof, ack));
    const next = box.packet();
    check(put(reopened, next), next, 'stored');
  } finally {
    reopened.close();
  }
});

test('invalid existing options cannot silently fall back to creation', t => {
  const root = temporaryDirectory(t);
  const path = join(root, 'mail.sqlite');
  const invalid = [
    ...[undefined, null, 0, 1, 'true'].map(existing => ({ path, existing })),
    { path, get existing() { throw new Error('unexpected getter'); } },
    Object.assign(Object.create({ existing: true }), { path }),
    new Proxy({ path, existing: false }, {}),
  ];
  for (const options of invalid) {
    assert.throws(() => openMailbox(options).close(), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual(readdirSync(root), []);
});
