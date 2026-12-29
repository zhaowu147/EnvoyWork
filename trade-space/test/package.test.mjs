import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { files } from '../ops/files.mjs';

function run(root, action, file, ok = true) {
  const child = spawnSync(process.execPath, ['ops/package.mjs', action, file],
    { cwd: root, encoding: 'utf8', env: {}, timeout: 5000 });
  assert.equal(child.status, ok ? 0 : 1);
  assert.equal(child.stderr, '');
  const result = JSON.parse(child.stdout);
  assert.equal(result.ok, ok);
  if (!ok) assert.deepEqual(result, { ok: false, error: 'PACKAGE_CHECK_FAILED' });
  return result;
}

test('only named regular files ship and every member matches an independent digest', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'trade-pack-'));
  const root = temp.path;
  mkdirSync(join(root, 'ops'));
  for (const name of ['files.mjs', 'package.mjs']) {
    copyFileSync(new URL('../ops/' + name, import.meta.url), join(root, 'ops', name));
  }
  const source = name => join(root, name);
  const expected = [];
  for (const name of files.toSorted()) {
    mkdirSync(dirname(source(name)), { recursive: true });
    const data = Buffer.alloc(510 + expected.length, expected.length);
    writeFileSync(source(name), data);
    expected.push(createHash('sha256').update(data).digest('hex') + '  ' + name);
  }
  for (const name of ['key.json', 'store/local.db', 'web/notes.md', 'web/test/journey.mjs',
    'test/dispute.mjs', 'test/operators.mjs', 'test/decision.mjs', 'test/single.mjs',
    'web/test/decision-browser.mjs', 'client/copy.json', 'escrow/ledger.sqlite']) {
    mkdirSync(dirname(source(name)), { recursive: true });
    writeFileSync(source(name), 'private fixture');
  }
  const archive = source('first.tar');
  const built = run(root, 'pack', archive);
  assert.equal(run(root, 'verify', archive).sha256, built.sha256);
  run(root, 'pack', archive, false);
  const second = source('second.tar');
  assert.equal(run(root, 'pack', second).sha256, built.sha256);
  const extracted = source('unpacked');
  mkdirSync(extracted);
  const unpack = spawnSync('/usr/bin/tar', ['-xvf', archive], {
    cwd: extracted, env: {}, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(unpack.status, 0);
  const listing = spawnSync('/usr/bin/tar', ['-tf', archive], { encoding: 'utf8', env: {}, timeout: 5000 });
  assert.equal(listing.status, 0);
  assert.deepEqual(listing.stdout.trim().split('\n'), [...files.toSorted(), 'SHA256SUMS']);
  assert.equal(readFileSync(join(extracted, 'SHA256SUMS'), 'utf8'), expected.join('\n') + '\n');
  for (const name of files) assert.ok(readFileSync(source(name)).equals(readFileSync(join(extracted, name))));

  const original = readFileSync(archive);
  const changed = Buffer.from(original);
  changed[513] ^= 1;
  for (const bytes of [changed, original.subarray(0, -512), Buffer.concat([original, Buffer.alloc(512)])]) {
    writeFileSync(second, bytes);
    run(root, 'verify', second, false);
  }
  const allowed = source('web/app.mjs');
  writeFileSync(allowed, 'changed');
  run(root, 'verify', archive, false);
  unlinkSync(allowed);
  run(root, 'pack', source('missing.tar'), false);
  symlinkSync(source('key.json'), allowed);
  run(root, 'pack', source('linked.tar'), false);
  unlinkSync(allowed);
  writeFileSync(allowed, 'ordinary');
  renameSync(source('web'), source('original'));
  symlinkSync(source('original'), source('web'));
  run(root, 'pack', source('indirect.tar'), false);
});
