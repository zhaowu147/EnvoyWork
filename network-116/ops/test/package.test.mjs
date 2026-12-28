import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MIB = 1024 * 1024;
const names = ['server.mjs', 'core/index.mjs'];

function fixture(t, files = names) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ops = join(root, 'ops');
  mkdirSync(ops);
  mkdirSync(join(root, 'core'));
  for (const file of ['package.mjs', 'tar.mjs']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(ops, file));
  }
  writeFileSync(join(ops, 'files.mjs'), [
    'export const FILES = ' + JSON.stringify(files) + ';',
    'export const ASSISTANT_FILES = ["core/index.mjs", "assistant/index.mjs"];',
  ].join('\n'));
  for (const file of names) writeFileSync(join(root, file), '合成 ' + file);
  function run(success, ...args) {
    const child = spawnSync(process.execPath, [join(ops, 'package.mjs'), ...args], {
      cwd: ops, env: {}, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(child.status, success ? 0 : 1, child.stderr);
    assert.ok(!child.stderr.includes(root));
    return child.stdout;
  }
  return {
    root, run, file: join(root, names[1]),
    tar: join(root, 'release.tar'), stage: join(root, 'runtime'),
  };
}

test('the assistant and server can be built separately and cannot verify each other', t => {
  const { root, run, tar, stage } = fixture(t);
  const client = tar + '.client';
  const dir = join(root, 'assistant');
  run(true, 'pack', tar);
  run(false, '--assistant', 'pack', client);
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.mjs'), 'synthetic assistant');
  writeFileSync(join(dir, 'private.sqlite'), 'not for distribution');
  run(true, '--assistant', 'pack', client);
  run(false, 'verify', client);
  run(false, '--assistant', 'verify', tar);
  run(false, '--assistant', 'stage', tar, stage);
  assert.ok(!existsSync(stage));
  rmSync(join(root, 'server.mjs'));
  run(true, '--assistant', 'verify', client);
  run(true, '--assistant', 'stage', client, stage);
  assert.deepEqual(readdirSync(stage).sort(), ['SHA256SUMS', 'assistant', 'core']);
  assert.deepEqual(readdirSync(join(stage, 'assistant')), ['index.mjs']);
  assert.equal(readFileSync(join(stage, 'SHA256SUMS'), 'utf8'), run(true, '--assistant', 'manifest'));
});

test('reproducible ustar, ordered digests, isolated stage and exclusive outputs', t => {
  const { root, run, file, tar, stage } = fixture(t);
  const sums = names.toSorted().map(name =>
    createHash('sha256').update('合成 ' + name).digest('hex') + '  ' + name + '\n'
  ).join('');
  assert.equal(run(true, 'manifest'), sums);
  run(true, 'pack', tar);
  chmodSync(file, 0o700);
  utimesSync(file, 1, 1);
  writeFileSync(join(root, 'core', 'extra.sqlite'), 'excluded');
  run(true, 'pack', tar + '.second');
  const bytes = readFileSync(tar);
  assert.deepEqual(bytes, readFileSync(tar + '.second'));
  let start = 0;
  for (const name of [...names.toSorted(), 'SHA256SUMS']) {
    const block = bytes.subarray(start, start + 512);
    assert.equal(block.toString('ascii', 0, block.indexOf(0)), name);
    assert.equal(block.toString('ascii', 257, 265), 'ustar\x0000');
    assert.equal(block.toString('ascii', 136, 147), '00000000000');
    const checksum = block.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    assert.equal(parseInt(block.toString('ascii', 148, 154), 8), checksum);
    const size = parseInt(block.toString('ascii', 124, 135), 8);
    start += 512 * (1 + Math.ceil(size / 512));
  }
  assert.deepEqual(bytes.subarray(start), Buffer.alloc(1024));
  run(true, 'verify', tar);
  run(true, 'stage', tar, stage);
  assert.deepEqual(readdirSync(stage).sort(), ['SHA256SUMS', 'core', 'server.mjs']);
  assert.deepEqual(readdirSync(join(stage, 'core')), ['index.mjs']);
  assert.equal(readFileSync(join(stage, 'SHA256SUMS'), 'utf8'), sums);
  assert.deepEqual(readFileSync(join(stage, names[1])), readFileSync(file));
  run(false, 'stage', tar, stage);
  run(false, 'pack', file);
  assert.equal(readFileSync(file, 'utf8'), '合成 ' + names[1]);
  writeFileSync(file, 'changed');
  run(false, 'verify', tar);
});

test('missing, empty, oversized, hardlinked and symlinked source entries', t => {
  const { root, file, run, tar } = fixture(t);
  rmSync(file);
  run(false, 'pack', tar);
  writeFileSync(file, '');
  run(false, 'pack', tar);
  truncateSync(file, MIB + 1);
  run(false, 'pack', tar);
  writeFileSync(file, 'source');
  const copy = join(root, 'alias');
  linkSync(file, copy);
  run(false, 'pack', tar);
  rmSync(file);
  symlinkSync(copy, file);
  run(false, 'pack', tar);
  rmSync(file);
  renameSync(copy, file);
  const core = join(root, 'core');
  renameSync(core, core + '-real');
  symlinkSync(core + '-real', core, 'dir');
  run(false, 'pack', tar);
  assert.ok(!existsSync(tar));
});

test('16 MiB aggregate limit including boundary', t => {
  const files = Array.from({ length: 17 }, (_, i) => 'item' + i);
  const { root, run } = fixture(t, files);
  for (const name of files) {
    writeFileSync(join(root, name), '');
    truncateSync(join(root, name), MIB);
  }
  run(false, 'manifest');
  for (const name of files.slice(-2)) truncateSync(join(root, name), MIB / 2);
  run(true, 'manifest');
});

test('reject links, modified headers, truncation and unlisted trailing bytes before staging', t => {
  const { root, run, tar, stage } = fixture(t);
  run(true, 'pack', tar);
  const bytes = readFileSync(tar);
  const alias = join(root, 'alias');
  symlinkSync(tar, alias);
  run(false, 'verify', alias);
  rmSync(alias);
  linkSync(tar, alias);
  run(false, 'verify', alias);
  rmSync(alias);
  const modified = Buffer.from(bytes);
  modified.write('../outside');
  for (const bad of [modified, bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.alloc(512)])]) {
    writeFileSync(tar, bad);
    run(false, 'stage', tar, stage);
    assert.ok(!existsSync(stage));
  }
  truncateSync(tar, 64 * MIB);
  run(false, 'verify', tar);
});
