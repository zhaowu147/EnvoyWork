import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { launch as runCli } from './cli.mjs';

const origin = 'http://127.0.0.1:19500';

function sandbox(t, mode = 0o750) {
  // Keep enough room for the launcher's private bind name on Darwin.
  const root = mkdtempSync(join(realpathSync('/tmp'), 'ew-'));
  const run = join(root, 'run');
  const socket = join(run, 's');
  mkdirSync(run);
  chmodSync(run, mode);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  async function launch(target = socket, db = 'db', rejected = false) {
    const args = ['--db', join(root, db), '--origin', origin, '--proxy-socket', target];
    return runCli(root, args, rejected);
  }
  return { root, run, socket, launch, reject: (path, db) => launch(path, db, true) };
}

async function verifySite(service) {
  const site = await service.call('/.well-known/envoywork.json');
  assert.ok(site.node === origin && site.version === '116' && site.scope === 'local');
}

test('Unix CLI owns a 0660 socket exclusively and releases it for restart', async t => {
  const { root, launch, reject, socket } = sandbox(t);
  const service = await launch();
  assert.ok(existsSync(socket), 'missing Unix socket');
  const entry = lstatSync(socket);
  assert.ok(entry.isSocket());
  assert.equal(entry.mode & 0o7777, 0o660);
  assert.equal(entry.uid, process.getuid());
  assert.equal(entry.gid, lstatSync(join(root, 'run')).gid);
  await verifySite(service);
  await reject(socket, 'independent-db');
  assert.ok(!existsSync(join(root, 'independent-db')));
  assert.ok(existsSync(socket), 'second process removed socket');
  assert.equal(lstatSync(socket).ino, entry.ino);
  await verifySite(service);
  assert.ok(await service.stop() === '');
  assert.ok(!existsSync(socket));
  const restarted = await launch();
  await verifySite(restarted);
  assert.ok(await restarted.stop() === '');
  assert.ok(!existsSync(socket));
});

test('abrupt process death leaves a stale socket that a restart must not remove', async t => {
  const { launch, reject, socket } = sandbox(t);
  const service = await launch();
  const original = lstatSync(socket);
  await service.stop('SIGKILL');
  await reject(socket);
  assert.equal(lstatSync(socket).ino, original.ino);
});

test('Unix CLI refuses unsafe modes, noncanonical paths and linked directories', async t => {
  const { root, run, socket, reject } = sandbox(t);
  for (const mode of [0o770, 0o755, 0o777]) {
    chmodSync(run, mode);
    await reject(socket);
  }
  chmodSync(run, 0o750);
  await reject(run + '/../run/s');
  const alias = join(root, 'alias');
  symlinkSync(run, alias);
  await reject(join(alias, 's'));
  assert.ok(!existsSync(socket));
});

test('Unix CLI leaves existing files and dangling links intact', async t => {
  const { socket, reject } = sandbox(t);
  writeFileSync(socket, 'keep');
  await reject(socket);
  assert.ok(readFileSync(socket, 'utf8') === 'keep');
  symlinkSync(socket, socket + '-link');
  await reject(socket + '-link');
  assert.ok(lstatSync(socket + '-link').isSymbolicLink());
  assert.ok(readFileSync(socket, 'utf8') === 'keep');
  symlinkSync(socket + '-missing', socket + '-dangling');
  await reject(socket + '-dangling');
  assert.ok(lstatSync(socket + '-dangling').isSymbolicLink());
  assert.ok(!existsSync(socket + '-missing'));
});

test('Unix shutdown preserves a replacement placed at the original name', async t => {
  const { socket, launch } = sandbox(t, 0o700);
  const service = await launch();
  await verifySite(service);
  renameSync(socket, socket + '-moved');
  writeFileSync(socket, 'replacement', { flag: 'wx' });
  assert.ok(await service.stop() === '');
  assert.ok(existsSync(socket), 'shutdown removed replacement');
  assert.ok(readFileSync(socket, 'utf8') === 'replacement');
});
