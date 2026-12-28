import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { lockDirectory, parseOptions } from '../run.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'directory.sqlite');
}

test('only explicit CLI options, with ephemeral port and separate hints', () => {
  assert.deepEqual(parseOptions(['--db', 'new.db']), {
    path: resolve('new.db'), port: 0, origin: undefined, alternatives: [],
  });
  assert.deepEqual(parseOptions([
    '--alternative', 'https://one.example', '--db', 'new.db',
    '--port', '65535', '--origin', 'https://directory.example',
    '--alternative', 'https://two.example',
  ]), {
    path: resolve('new.db'), port: 65535, origin: 'https://directory.example',
    alternatives: ['https://one.example', 'https://two.example'],
  });
  for (const args of [
    [], ['--db'], ['--db', ''], ['--db', ':memory:'], ['--db', 'file:old'],
    ['--db', 'data/'], ['--db', 'db-wal'], ['--db', 'db.116-lock'],
    ['--db', 'a', '--db', 'b'], ['--db', 'a', '--port', '0', '--port', '1'],
    ['--db', 'a', '--origin', '--port'], ['--db', 'a', '--host', '0.0.0.0'],
    ...['-1', '65536', '1.5', '+0', ' 0', '00', '5e1'].map(p => ['--db', 'a', '--port', p]),
  ]) {
    assert.throws(() => parseOptions(args), { message: 'INVALID_OPTIONS' });
  }
});

test('startup failure discloses neither the path nor the bad option', t => {
  const path = sandbox(t);
  const server = resolve(import.meta.dirname, '../../server.mjs');
  const child = spawnSync(process.execPath, [server, '--db', path, '--port', 'fake-option'], {
    env: {}, timeout: 5_000, encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /INVALID_OPTIONS/);
  assert.ok(!child.stderr.includes(path) && !child.stderr.includes('fake-option'));
});

test('a second process cannot serve the same file until release', t => {
  const path = sandbox(t);
  const launcher = new URL('../run.mjs', import.meta.url).href;
  const code = `
    import { lockDirectory } from '${launcher}';
    try {
      lockDirectory(process.argv[1]).close();
    } catch {
      process.exitCode = 2;
    }
  `;
  function probe() {
    return spawnSync(process.execPath, ['--input-type=module', '--eval', code, path], {
      env: {}, timeout: 5_000,
    }).status;
  }
  const lock = lockDirectory(path);
  try {
    assert.equal(existsSync(path + '.116-lock-journal'), false);
    assert.equal(probe(), 2);
  } finally {
    lock.close();
  }
  assert.equal(probe(), 0);
  assert.equal(readFileSync(path + '.116-lock').length, 0);
});

test('existing links and unrelated lock contents are left untouched', t => {
  const path = sandbox(t);
  const target = path + '.other';
  writeFileSync(target, 'untouched');
  for (const suffix of ['', '.116-lock', '-journal', '-shm', '-wal']) {
    for (const link of [symlinkSync, linkSync]) {
      link(target, path + suffix);
      assert.throws(() => lockDirectory(path), { message: 'INVALID_PATH' });
      rmSync(path + suffix);
    }
  }
  const foreignJournal = path + '.116-lock-journal';
  writeFileSync(foreignJournal, 'unrelated');
  assert.throws(() => lockDirectory(path), { message: 'INVALID_LOCK' });
  assert.equal(readFileSync(foreignJournal, 'utf8'), 'unrelated');
  rmSync(foreignJournal);
  writeFileSync(path + '.116-lock', 'foreign');
  assert.throws(() => lockDirectory(path), { message: 'INVALID_LOCK' });
  assert.equal(readFileSync(path + '.116-lock', 'utf8'), 'foreign');
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});
