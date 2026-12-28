import assert from 'node:assert/strict';
import {
  chmodSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { hashMail, mailId, verifyReceipt } from '../../core/mail.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMailbox } from '../index.mjs';

function temporaryFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ew-mail-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'mail.db');
}

function status() {
  return { action: 'status', box: createOwner().owner, mid: mailId(), digest: hashMail({}) };
}

// Keep any unexpected exception or returned signing material out of test output.
function refused(operation, codes = ['UNAVAILABLE', 'INVALID_INPUT']) {
  let safe = false;
  try {
    operation();
  } catch (error) {
    safe = codes.includes(error.code) && error.message === error.code && !error.cause;
  }
  assert.ok(safe, 'expected a sanitized storage error');
}

test('foreign, empty and public directory files stay untouched', t => {
  const path = temporaryFile(t);
  writeFileSync(path, '', { mode: 0o600 });
  const db = new DatabaseSync(path + '.other');
  db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  db.close();
  openDirectory({ path: path + '.public' }).close();

  for (const file of [path, path + '.other', path + '.public']) {
    chmodSync(file, 0o600);
    const original = readFileSync(file);
    refused(() => openMailbox({ path: file }).close());
    assert.ok(original.equals(readFileSync(file)));
  }
});

test('mailbox is private and cannot be opened through links or loose permissions', {
  skip: process.platform === 'win32',
}, t => {
  const path = temporaryFile(t);
  openMailbox({ path }).close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const alias = path + '.alias';
  symlinkSync(path, alias);
  refused(() => openMailbox({ path: alias }).close());
  unlinkSync(alias);
  linkSync(path, alias);
  refused(() => openMailbox({ path }).close());
  unlinkSync(alias);
  chmodSync(path, 0o644);
  refused(() => openMailbox({ path }).close());
});

test('a replaced file cannot receive a receipt from the old handle', {
  skip: process.platform === 'win32',
}, t => {
  const path = temporaryFile(t);
  const input = status();
  const mailbox = openMailbox({ path });
  try {
    renameSync(path, path + '.old');
    writeFileSync(path, '', { mode: 0o600 });
    refused(() => mailbox.handle(input, 'local'), ['UNAVAILABLE']);
    assert.equal(statSync(path).size, 0);
  } finally {
    mailbox.close();
  }
});

test('original node verifies receipts after restart and recovery from writer contention', t => {
  const path = temporaryFile(t);
  const first = openMailbox({ path });
  const key = first.key;
  first.close();
  const mailbox = openMailbox({ path });
  try {
    assert.ok(mailbox.key === key);
    const input = status();
    const writer = new DatabaseSync(path);
    try {
      writer.exec('BEGIN IMMEDIATE');
      refused(() => mailbox.handle(input, 'local'), ['UNAVAILABLE', 'CAPACITY']);
    } finally {
      writer.close();
    }
    const receipt = verifyReceipt(mailbox.handle(input, 'local'), key);
    assert.ok(receipt.request === hashMail(input));
    assert.equal(receipt.result.state, 'missing');
  } finally {
    mailbox.close();
  }
});
