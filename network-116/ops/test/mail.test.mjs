import assert from 'node:assert/strict';
import { linkSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { isolatedRuntime } from '../../test/runtime.mjs';
import { parseOptions } from '../run.mjs';

test('mail is opt-in and must have its own persistent database path', () => {
  const base = ['--db', 'x'];
  const expected = { path: resolve('x'), port: 0, origin: undefined, alternatives: [] };
  assert.deepEqual(parseOptions(base), expected);
  assert.deepEqual(parseOptions([...base, '--mail', 'y']), { ...expected, mail: resolve('y') });

  const invalid = [
    '', ' y', 'y ', '--port', 'y\0z', 'y/', ':memory:', 'file:y', 'FILE::memory:',
    'x', './x', 'sub/../x', 'x-wal', 'x-shm', 'x-journal', 'x.116-lock',
    'y-wal', 'y-shm', 'y-journal', 'y.116-lock',
  ];
  for (const tail of [[], ['y', '--mail', 'z'], ...invalid.map(value => [value])]) {
    assert.throws(() => parseOptions([...base, '--mail', ...tail]), { message: 'INVALID_OPTIONS' });
  }
});

test('directory and mailbox have independent exclusive locks and reopen after shutdown', async t => {
  const kit = await isolatedRuntime(t);
  const db = join(kit.state, 'directory.sqlite');
  const mail = join(kit.state, 'mail.sqlite');
  const other = join(kit.state, 'other.sqlite');
  const reject = (directory, mailbox) => {
    kit.rejectStart(directory, { extra: ['--mail', mailbox] });
  };

  const first = await kit.start(t, db, '--mail', mail);
  assert.ok(statSync(mail).size > 0);
  assert.notEqual(statSync(mail).ino, statSync(db).ino);
  reject(other, mail);
  reject(db, other);
  await first.stop();

  // Neither database may be repurposed as the other type on restart.
  reject(mail, db);
  const alias = join(kit.state, 'alias.sqlite');
  for (const link of [symlinkSync, linkSync]) {
    link(db, alias);
    try {
      reject(db, alias);
    } finally {
      unlinkSync(alias);
    }
  }

  const restarted = await kit.start(t, db, '--mail', mail);
  await restarted.stop('SIGINT');
});
