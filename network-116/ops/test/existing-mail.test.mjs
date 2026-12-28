import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch as run } from './cli.mjs';

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-existing-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, db: join(root, 'directory'), mail: join(root, 'mail') };
}

async function launch({ root, db, mail }, expected, { strict = false, inspect } = {}) {
  const args = ['--db', db, '--mail', mail, '--port', '0'];
  if (!strict) args.push('--mail-mode', 'existing');
  const service = await run(root, args, expected === 'reject');
  if (expected === 'reject') return;
  const enabled = expected === 'enabled';
  try {
    const manifest = await service.call('/.well-known/envoywork.json');
    assert.ok(manifest.network === 'EnvoyWork' && manifest.capabilities.includes('search'));
    assert.equal(Object.hasOwn(manifest, 'mail'), enabled);
    assert.equal(Object.hasOwn(manifest.endpoints, 'mail'), enabled);
    assert.equal(manifest.capabilities.includes('mail'), enabled);
    if (enabled) assert.ok(manifest.mail.key.startsWith('ew1:'));
    else await service.call('/v5/mail', {}, {}, 404);
    await inspect?.();
    return manifest.mail?.key;
  } finally {
    const err = await service.stop();
    assert.ok(err === (enabled ? '' : 'MAIL_UNAVAILABLE\n'), 'unexpected diagnostics');
  }
}

test('existing never creates a missing mailbox', async t => {
  const files = sandbox(t);
  await launch(files, 'disabled', {
    inspect: () => assert.ok(!existsSync(files.mail)),
  });
  assert.ok(!existsSync(files.mail));
});

for (const [name, bytes] of [['empty', ''], ['corrupt', 'invalid database']]) {
  test(name + ' mailbox remains byte-for-byte intact when disabled', async t => {
    const files = sandbox(t);
    writeFileSync(files.mail, bytes, { mode: 0o600 });
    const inode = statSync(files.mail).ino;
    await launch(files, 'disabled');
    assert.ok(statSync(files.mail).ino === inode && readFileSync(files.mail, 'utf8') === bytes);
    if (bytes) await launch(files, 'reject', { strict: true });
  });
}

test('exclusive owner survives competing starts and both restart modes', async t => {
  const files = sandbox(t);
  const other = { ...files, db: join(files.root, 'another') };
  const original = await launch(files, 'enabled', {
    strict: true,
    async inspect() {
      assert.equal(statSync(files.mail).mode & 0o777, 0o600);
      await launch(other, 'disabled');
      await launch(other, 'reject', { strict: true });
    },
  });
  assert.ok(await launch(files, 'enabled') === original);
  assert.ok(await launch(files, 'enabled', { strict: true }) === original);
});

test('unsafe mailbox permissions do not enable mail or trigger replacement', async t => {
  const files = sandbox(t);
  const original = await launch(files, 'enabled', { strict: true });
  chmodSync(files.mail, 0o640);
  await launch(files, 'disabled');
  assert.equal(statSync(files.mail).mode & 0o777, 0o640);
  chmodSync(files.mail, 0o600);
  assert.ok(await launch(files, 'enabled') === original);
});

test('aliases, linked side files and lock side files are fatal even in existing mode', async t => {
  const files = sandbox(t);
  const original = await launch(files, 'enabled', { strict: true });
  await launch({ ...files, mail: files.db }, 'reject');
  const alias = join(files.root, 'alias');
  symlinkSync(files.root, alias);
  await launch({ ...files, mail: join(alias, 'directory') }, 'reject');
  unlinkSync(alias);
  for (const link of [linkSync, symlinkSync]) {
    link(files.mail, alias);
    await launch({ ...files, mail: alias }, 'reject');
    unlinkSync(alias);
  }
  for (const suffix of ['-wal', '-shm', '-journal', '.116-lock-journal']) {
    const side = files.mail + suffix;
    symlinkSync(files.db, side);
    await launch(files, 'reject');
    unlinkSync(side);
  }
  assert.ok(await launch(files, 'enabled') === original);
});

test('a damaged primary directory never falls back to mail-only service', async t => {
  const files = sandbox(t);
  await launch(files, 'enabled', { strict: true });
  writeFileSync(files.db, 'invalid database');
  await launch(files, 'reject');
});
