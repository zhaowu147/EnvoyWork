import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateIdentity } from '../../protocol/client.mjs';
import { verify } from '../../protocol/verify.mjs';
import { openStore } from '../index.mjs';
import { audit, fixture, history, invitation, list, receipt, say } from './support.mjs';

const unavailable = { code: 'UNAVAILABLE' };

// A separate process gets only a verified-by-signature request and public configuration.
// No signing key or participant data appears in command arguments or child output.
function child(dir, reviewer, packet, crash = false) {
  const code = `
    import { readFileSync } from 'node:fs';
    import { openStore } from './store/index.mjs';
    import { verify } from './protocol/verify.mjs';
    const { dir, reviewer, packet, crash } = JSON.parse(readFileSync(0, 'utf8'));
    try {
      const db = openStore({ dir, reviewer, mode: 'existing' });
      db.execute(verify(packet, db.provider));
      if (crash) process.kill(process.pid, 'SIGKILL');
      db.close();
    } catch (e) {
      process.exitCode = e.code === 'UNAVAILABLE' ? 17 : 18;
    }
  `;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    cwd: new URL('../../', import.meta.url),
    input: JSON.stringify({ dir, reviewer: reviewer.address, packet, crash }),
    timeout: 5000, env: {}, stdio: ['pipe', 'ignore', 'ignore'],
  });
}

test('the exclusive writer survives contention, then a committed crash recovers without a stale lock', async t => {
  const { owner, reviewer, outsider, provider, dir, call, prepare, joinPair, close, reopen } = await fixture(t);
  const space = await joinPair();
  const pending = await prepare(owner, say(space, 'Keep this exact sentence.'));
  const config = { dir, reviewer: reviewer.address, mode: 'existing' };
  assert.throws(() => openStore({ ...config, mode: 'create' }), { code: 'CONFLICT' });
  assert.throws(() => openStore(config), unavailable);
  assert.equal(child(dir, reviewer, pending).status, 17);
  assert.equal((await call(owner, history(space))).events.length, 3);
  close();
  close();
  await assert.rejects(call(owner, list()), unavailable);
  assert.throws(() => openStore({ ...config, reviewer: outsider.address }), { code: 'DENIED' });
  assert.equal(child(dir, reviewer, pending, true).signal, 'SIGKILL');
  assert.equal(reopen(), provider);
  assert.deepEqual(await call(owner, receipt(space, pending.rid)), { space, seq: 4 });
  const page = await call(owner, history(space));
  assert.equal(page.events.length, 4);
  assert.equal(page.events.at(-1).data.text, pending.action.text);
});

test('private paths, literal filename characters and store identity are enforced without repair', async t => {
  const { address: reviewer } = await generateIdentity();
  const root = mkdtempSync(join(tmpdir(), 'trade-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'Test #1 ?');
  const file = join(dir, 'trade.sqlite');
  const open = mode => openStore({ dir, reviewer, mode });
  assert.throws(() => open('existing'), unavailable);
  assert.equal(existsSync(dir), false);
  const first = open('create');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  first.close();
  const second = open('existing');
  assert.equal(second.provider, first.provider);
  second.close();
  chmodSync(dir, 0o750);
  assert.throws(() => open('existing'), unavailable);
  chmodSync(dir, 0o700);
  chmodSync(file, 0o640);
  assert.throws(() => open('existing'), unavailable);
  chmodSync(file, 0o600);
  const indirect = join(root, 'alias');
  symlinkSync(dir, indirect);
  assert.throws(() => openStore({ dir: indirect, reviewer, mode: 'existing' }), unavailable);
  const other = join(root, 'other');
  mkdirSync(other, { mode: 0o700 });
  const alias = join(other, 'trade.sqlite');
  linkSync(file, alias);
  assert.throws(() => open('existing'), unavailable);
  rmSync(alias);
  symlinkSync(file, alias);
  assert.throws(() => openStore({ dir: other, reviewer, mode: 'existing' }), unavailable);
  rmSync(alias);
  const unrelated = new DatabaseSync(alias);
  unrelated.exec('CREATE TABLE unrelated (a INTEGER)');
  unrelated.close();
  chmodSync(alias, 0o600);
  assert.throws(() => openStore({ dir: other, reviewer, mode: 'existing' }), unavailable);
  const different = open('existing');
  assert.equal(different.provider, first.provider);
  different.close();
});

test('a replaced file cannot collect a receipt from the old open connection', async t => {
  const { dir, call, owner } = await fixture(t);
  chmodSync(dir, 0o750);
  await assert.rejects(call(owner, invitation), unavailable);
  chmodSync(dir, 0o700);
  assert.equal((await call(owner, list())).spaces.length, 0);
  renameSync(join(dir, 'trade.sqlite'), join(dir, 'moved'));
  await assert.rejects(call(owner, invitation), unavailable);
});

test('a cold backup preserves the provider and audit but cannot substitute for a later closure', async t => {
  const { dir, provider, reviewer, owner, peer, call, prepare, joinPair, close, reopen } = await fixture(t);
  const space = await joinPair();
  await call(reviewer, history(space));
  close();
  const root = mkdtempSync(join(tmpdir(), 'trade-copy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backup = join(root, 'staged');
  cpSync(dir, backup, { recursive: true, force: false, errorOnExist: true });
  reopen();
  const closed = await call(peer, { op: 'close', space });
  close();

  const staged = openStore({ dir: backup, reviewer: reviewer.address, mode: 'existing' });
  try {
    assert.equal(staged.provider, provider);
    const read = async (who, action) => staged.execute(verify(await prepare(who, action), provider));
    const before = await read(owner, history(space));
    assert.equal(before.state, 'open');
    assert.ok(before.events.at(-1).seq < closed.seq);
    assert.deepEqual((await read(reviewer, audit(space))).entries.map(e => e.op), ['history']);
  } finally {
    staged.close();
  }
  assert.equal(reopen(), provider);
  assert.equal((await call(owner, history(space))).state, 'closed');
});

test('the per-space event ceiling preserves owner revocation, closure and export', async t => {
  const { call, owner, peer, agent, joinPair, reopen } = await fixture(t);
  const space = await joinPair();
  await call(owner, { op: 'grant', space, agent: agent.address, until: Date.now() + 60_000 });
  for (let seq = 5; seq <= 4096; seq++) {
    const result = await call(peer, say(space, 'Synthetic message'));
    assert.equal(result.seq, seq);
  }
  reopen();
  await assert.rejects(call(peer, say(space, 'Excess')), { code: 'LIMIT' });
  assert.equal((await call(owner, { op: 'revoke', space, agent: agent.address })).seq, 4097);
  assert.equal((await call(peer, { op: 'close', space })).seq, 4098);
  const final = await call(owner, history(space, 4094));
  assert.deepEqual(final.events.map(event => event.op), ['say', 'say', 'revoke', 'close']);
  assert.equal(final.next, null);
});
