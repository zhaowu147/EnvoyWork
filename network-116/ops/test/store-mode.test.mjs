import assert from 'node:assert/strict';
import {
  existsSync, linkSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRelay } from '../../test/relay.mjs';
import { launch } from './cli.mjs';

const existing = ['--store-mode', 'existing'];
const mailMode = ['--mail-mode', 'existing'];
const manifest = '/.well-known/envoywork.json';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-store-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'posts');
  const mesh = join(root, 'index');
  const mail = join(root, 'mail');
  const spare = join(root, 'spare');
  const base = (path = db) => ['--db', path, '--port', '0'];
  const index = (path = mesh) => ['--origin', 'http://127.0.0.1:12000', '--mesh', path];
  const all = [...base(), ...index(), '--mail', mail];
  const restart = [...all, ...existing, ...mailMode];
  const reject = args => launch(root, args, true);
  async function inspect(args, diagnostics = '') {
    const service = await launch(root, args);
    try {
      return await service.call(manifest);
    } finally {
      assert.ok(await service.stop() === diagnostics, 'unexpected startup diagnostics');
    }
  }
  return { root, db, mesh, mail, spare, base, index, all, restart, reject, inspect };
}

test('existing is explicit, unique and requires matching mail policy', async t => {
  const { base, all, restart, mail, reject, inspect } = fixture(t);
  await inspect(base());
  for (const args of [
    [...base(), '--store-mode'],
    [...base(), '--store-mode', 'create'],
    [...base(), ...existing, ...existing],
    [...base(), ...existing, ...mailMode],
    [...all, ...existing],
  ]) await reject(args);
  assert.ok(!existsSync(mail));
  const plain = await inspect([...base(), ...existing]);
  assert.ok(!plain.mesh && !plain.mail && plain.capabilities.includes('search'));
  await inspect(all);
  await reject([...all, ...existing]);
  await inspect(restart);
});

for (const role of ['db', 'mesh']) {
  test(role + ' must already exist and be initialized without repair', async t => {
    const files = fixture(t);
    const path = files[role];
    await files.inspect(files.all);
    renameSync(path, files.spare);
    await files.reject(files.restart);
    assert.ok(!existsSync(path));
    for (const bytes of ['', 'invalid database']) {
      writeFileSync(path, bytes, { mode: 0o600 });
      await files.reject(files.restart);
      assert.ok(readFileSync(path, 'utf8') === bytes, 'invalid store was changed');
      unlinkSync(path);
    }
    renameSync(files.spare, path);
    await files.inspect(files.restart);
  });

  test(role + ' lock is exclusive and healthy service remains available', async t => {
    const { root, spare, base, index, all, restart, reject, inspect } = fixture(t);
    await inspect(all);
    await inspect(base(spare));
    const owner = await launch(root, restart);
    try {
      const contender = role === 'db' ? base() : [...base(spare), ...index()];
      await reject([...contender, ...existing]);
      assert.ok((await owner.call(manifest)).capabilities.includes('search'));
    } finally {
      assert.ok(await owner.stop() === '');
    }
    await inspect(restart);
  });
}

test('reject role mismatches and aliases, then reopen every original resource', async t => {
  const { db, mesh, spare, all, restart, base, index, inspect, reject } = fixture(t);
  const before = await inspect(all);
  await inspect(base(spare));
  await reject([...base(mesh), ...existing]);
  await reject([...base(), ...index(db), ...existing]);
  // A valid directory in the index slot passes path checks but must fail
  // after the process has acquired the other stores. Reuse every lock path.
  const saved = mesh + '.saved';
  renameSync(mesh, saved);
  renameSync(spare, mesh);
  await reject(restart);
  unlinkSync(mesh);
  renameSync(saved, mesh);
  const after = await inspect(restart);
  assert.ok(before.mesh.card.body.key === after.mesh.card.body.key && before.mail.key === after.mail.key);
  for (const link of [linkSync, symlinkSync]) {
    link(mesh, spare);
    await reject([...base(), ...index(spare), ...existing]);
    unlinkSync(spare);
  }
  await inspect(restart);
});

test('default creation and existing restart retain identities, missing mail alone degrades', async t => {
  const { mail, spare, all, restart, inspect } = fixture(t);
  const first = await inspect(all);
  renameSync(mail, spare);
  const limited = await inspect(restart, 'MAIL_UNAVAILABLE\n');
  assert.ok(!existsSync(mail) && !limited.mail && !limited.capabilities.includes('mail'));
  assert.ok(limited.capabilities.includes('search') && limited.mesh.card.body.mailKey === null);
  renameSync(spare, mail);
  for (const args of [restart, all]) {
    const next = await inspect(args);
    assert.ok(first.mesh.card.body.key && first.mesh.card.body.key === next.mesh.card.body.key);
    assert.ok(first.mail.key && first.mail.key === next.mail.key && next.mesh.card.body.mailKey === next.mail.key);
    assert.ok(first.people.epoch !== next.people.epoch && first.mesh.card.body.epoch !== next.mesh.card.body.epoch);
  }
});

test('a paired restart can toggle the read reserve while reusing all three stores', async t => {
  const { all, inspect } = fixture(t);
  const peer = await openRelay(t);
  const paired = [...all, '--peer', peer.url, '--batch-read', 'on'];
  const before = await inspect(paired);
  for (const extra of [['--single-read-reserve', '8'], []]) {
    const info = await inspect([...paired, ...existing, ...mailMode, ...extra]);
    assert.ok(info.pair === before.pair && info.mail.key === before.mail.key);
    assert.ok(info.mesh.card.body.key === before.mesh.card.body.key);
    assert.deepEqual(info.batchRead, { version: 1, max: 5 });
  }
});

test('an unclean exit releases both store locks and reopens the same identities', async t => {
  const { root, all, restart, inspect } = fixture(t);
  const first = await inspect(all);
  const service = await launch(root, restart);
  await service.stop('SIGKILL');
  const recovered = await inspect(restart);
  assert.ok(recovered.mesh.card.body.key === first.mesh.card.body.key);
  assert.ok(recovered.mail.key === first.mail.key);
});
