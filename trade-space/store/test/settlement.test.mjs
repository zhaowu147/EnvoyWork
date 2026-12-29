import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { existsSync, renameSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openEscrow } from '../../escrow/index.mjs';
import { newId, sign } from '../../protocol/client.mjs';
import { verify } from '../../protocol/verify.mjs';
import { openStore } from '../index.mjs';
import { history, invitation, receipt, say } from './support.mjs';
import { deal, offer, simulated } from './simulation.mjs';

const conflict = { code: 'CONFLICT' };
const denied = { code: 'DENIED' };
const unavailable = { code: 'UNAVAILABLE' };
const limit = { code: 'LIMIT' };

test('3.1 and 3.2 are distinct, pinned providers with private, non-overlapping stores', async t => {
  const { root, config, close, reopen, provider, buyer, other } = await simulated(t);
  close();
  const options = { ...config, mode: 'existing' };
  assert.throws(() => openStore({ ...options, escrowDir: undefined }), unavailable);
  assert.throws(() => openStore({ ...options, reviewer: other.address }), denied);
  assert.throws(() => openStore({ ...options, mode: 'create' }), conflict);
  const absent = join(root, 'absent');
  assert.throws(() => openStore({ ...options, escrowDir: absent }), unavailable);
  assert.equal(existsSync(absent), false);
  const alias = join(root, 'indirect');
  symlinkSync(config.escrowDir, alias);
  assert.throws(() => openStore({ ...options, escrowDir: alias }), unavailable);
  assert.throws(() => openStore({ ...options, escrowDir: config.dir }), { code: 'INVALID' });
  assert.throws(() => openStore({ ...options, escrowDir: join(config.dir, 'another') }), { code: 'INVALID' });
  const separate = { ...config, dir: join(root, 'other'), escrowDir: join(root, 'wrong') };
  openStore({ ...separate, mode: 'create' }).close();
  assert.throws(() => openStore({ ...options, escrowDir: separate.escrowDir }), unavailable);
  const substitute = join(root, 'same-provider-new-ledger');
  openEscrow({ dir: substitute, provider, mode: 'create' }).close();
  assert.throws(() => openStore({ ...options, escrowDir: substitute }), unavailable);
  const legacy = { reviewer: config.reviewer, dir: join(root, 'legacy') };
  const original = openStore({ ...legacy, mode: 'create' });
  const run = async action => original.execute(verify(await sign(buyer, original.provider, action), original.provider));
  try {
    assert.equal(Object.hasOwn(original, 'ledger'), false);
    const { space } = await run(invitation);
    await assert.rejects(run(offer(space)), { code: 'INVALID' });
    await assert.rejects(run(deal(space)), { code: 'INVALID' });
    await assert.rejects(run({ ...invitation, rules: 'trade-3.2' }), { code: 'INVALID' });
  } finally { original.close(); }
  assert.throws(() => openStore({ ...options, dir: legacy.dir }), unavailable);
  const old = openStore({ ...legacy, mode: 'existing' });
  assert.equal(old.provider, original.provider);
  old.close();
  reopen();
});

test('a real outage preserves original instructions across restarts for both funding and release', async t => {
  const { config, provider, close, reopen, buyer, seller, agent, reviewer, other,
    call, approved, run, prepare } = await simulated(t);
  const { space, basis, fund, quote } = await approved();
  const read = deal(space);
  const offline = config.escrowDir + '-offline';
  async function interrupted(action, before) {
    const packet = await prepare(buyer, action);
    renameSync(config.escrowDir, offline);
    let pending;
    let saved;
    try {
      saved = run(packet);
      const state = await call(reviewer, read);
      pending = state.pending;
      assert.deepEqual(state, { ...before, pending: {
        reference: pending.reference, op: action.op, seq: saved.seq,
      } });
      assert.equal(existsSync(config.escrowDir), false);
      assert.deepEqual(run(packet), saved);
      assert.deepEqual(await call(buyer, receipt(space, packet.rid)), saved);
      await assert.rejects(call(buyer, action), conflict);
      for (const op of ['cancel', 'pause', 'resume']) await assert.rejects(call(seller, { ...basis, op }), conflict);
      await assert.rejects(call(seller, { op: 'close', space }), conflict);
      await assert.rejects(call(seller, { ...offer(space), base: state.offer.seq }), conflict);
      await call(seller, say(space, 'Waiting for the original institution.'));
      const retry = { op: 'reconcile', space, target: pending.reference };
      for (const who of [other, agent, reviewer]) await assert.rejects(call(who, retry), denied);
      await assert.rejects(call(seller, { ...retry, target: newId() }), conflict);
      await call(seller, retry);
      assert.deepEqual((await call(buyer, read)).pending, pending);
      close();
    } finally {
      renameSync(offline, config.escrowDir);
    }
    const inspection = openEscrow({ dir: config.escrowDir, mode: 'existing', provider });
    try { assert.equal(inspection.lookup(pending.reference), null); }
    finally { inspection.close(); }
    reopen();
    assert.deepEqual(run(packet), saved);
    assert.deepEqual((await call(buyer, read)).pending, pending);
    const reconcile = await prepare(seller, { op: 'reconcile', space, target: pending.reference });
    const resolved = run(reconcile);
    assert.ok(resolved.seq > saved.seq);
    assert.deepEqual(run(reconcile), resolved);
    const state = await call(buyer, read);
    assert.equal(state.pending, null);
    const result = action.op === 'fund' ? state.funding : state.settlement;
    assert.equal(result.reference, pending.reference);
    assert.equal(result.op, action.op);
    await assert.rejects(call(buyer, reconcile.action), conflict);
    return state;
  }
  const funded = await interrupted(fund, await call(buyer, read));
  assert.equal(funded.phase, 'funded');
  const { seq: delivery } = await call(seller, { op: 'deliver', ...basis, base: 0, files: [], note: 'Finished.' });
  await call(buyer, { op: 'accept', ...basis, delivery });
  const release = { op: 'release', ...basis, amount: quote.sellerNet, delivery, currency: 'USD', payee: seller.address };
  const released = await interrupted(release, await call(seller, read));
  assert.equal(released.phase, 'released');
  const events = (await call(reviewer, history(space))).events;
  assert.deepEqual(events.filter(e => e.op === 'settled').map(e => e.data), [funded.funding, released.settlement]);
  assert.ok(events.filter(e => e.op === 'settled').every(e => e.actor === buyer.address));
});

// Deliberately stop the trade store before injecting or removing a failure in a disposable copy.
function offlineSql(site, statement) {
  site.close();
  const db = new DatabaseSync(join(site.config.dir, 'trade.sqlite'));
  try { db.exec(statement); } finally { db.close(); }
  site.reopen();
}

test('a failed command never dispatches, a failed confirmation recovers the already recorded refund', async t => {
  const site = await simulated(t);
  const { approved, call, buyer, seller, reviewer, run, prepare, config, provider } = site;
  const { space, fund, basis } = await approved('seller');
  const packet = await prepare(buyer, fund);
  offlineSql(site, "CREATE TRIGGER fail BEFORE INSERT ON events WHEN NEW.op='fund' BEGIN SELECT RAISE(ABORT, 'test'); END");
  assert.throws(() => run(packet), unavailable);
  assert.equal((await call(seller, deal(space))).pending, null);
  await assert.rejects(call(buyer, receipt(space, packet.rid)), { code: 'NOT_FOUND' });
  offlineSql(site, 'DROP TRIGGER fail');
  run(packet);
  const { seq: request } = await call(buyer, { ...basis, op: 'cancel' });
  const refund = { op: 'refund', ...basis, request, amount: fund.amount, currency: fund.currency, payee: buyer.address };
  offlineSql(site, "CREATE TRIGGER fail BEFORE INSERT ON events WHEN NEW.op='settled' BEGIN SELECT RAISE(ABORT, 'test'); END");
  const written = await call(seller, refund);
  const wait = await call(reviewer, deal(space));
  assert.equal(wait.phase, 'funded');
  assert.equal(wait.settlement, null);
  assert.equal(wait.pending.seq, written.seq);
  assert.equal(wait.pending.op, 'refund');
  await assert.rejects(call(buyer, { ...basis, op: 'withdraw', request }), conflict);
  site.close();
  const inspecting = openEscrow({ dir: config.escrowDir, mode: 'existing', provider });
  let external;
  try { external = inspecting.lookup(wait.pending.reference); } finally { inspecting.close(); }
  assert.equal(external.op, 'refund');
  offlineSql(site, 'DROP TRIGGER fail');
  const resolve = { op: 'reconcile', space, target: wait.pending.reference };
  await call(buyer, resolve);
  site.reopen();
  const final = await call(reviewer, deal(space));
  assert.equal(final.phase, 'refunded');
  assert.deepEqual(final.settlement, external);
  assert.deepEqual((await call(buyer, history(space))).events.filter(e => e.op === 'settled').map(e => e.data),
    [final.funding, external]);
});

test('ledger calls run outside trade transactions and an altered reply cannot confirm coverage', async t => {
  const { call, approved, buyer, seller } = await simulated(t);
  const { space, fund } = await approved();
  const spawn = childProcess.spawnSync;
  const exec = DatabaseSync.prototype.exec;
  let inTransaction = false;
  const attempts = [];
  const tracking = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql);
    inTransaction = this.isTransaction;
    return result;
  });
  const intercept = t.mock.method(childProcess, 'spawnSync', (...args) => {
    const request = JSON.parse(args[2].input);
    attempts.push({ inTransaction, lookup: Object.hasOwn(request, 'lookup') });
    const real = spawn(...args);
    const response = JSON.parse(real.stdout);
    if (request.settle) response.result.quote.sellerNet++;
    return { ...real, stdout: JSON.stringify(response) };
  });
  syncBuiltinESMExports();
  try {
    await call(buyer, fund);
    const pending = await call(buyer, deal(space));
    assert.equal(pending.phase, 'negotiation');
    assert.equal(pending.funding, null);
    await call(seller, { op: 'reconcile', space, target: pending.pending.reference });
    assert.equal((await call(buyer, deal(space))).phase, 'funded');
    assert.deepEqual(attempts, [{ inTransaction: false, lookup: false }, { inTransaction: false, lookup: true }]);
  } finally {
    intercept.mock.restore();
    tracking.mock.restore();
    syncBuiltinESMExports();
  }
});

test('ordinary saturation and repeated controls cannot spend the other owner’s completion allowance', async t => {
  const { call, approved, buyer, seller, reopen } = await simulated(t);
  const { basis, fund, space } = await approved();
  await call(buyer, fund);
  const events = (await call(buyer, history(space))).events;
  for (let seq = events.at(-1).seq + 1; seq <= 4096; seq++) {
    assert.equal((await call(buyer, say(space, 'Synthetic note'))).seq, seq);
  }
  await assert.rejects(call(seller, say(space, 'Full')), limit);
  for (let i = 0; i < 32; i++) {
    await call(seller, { ...basis, op: 'pause' });
    await call(seller, { ...basis, op: 'resume' });
  }
  await assert.rejects(call(seller, { ...basis, op: 'pause' }), limit);
  reopen();
  await call(buyer, { ...basis, op: 'pause' });
  const { seq: request } = await call(buyer, { ...basis, op: 'cancel' });
  await call(seller, { ...basis, op: 'refund', request, amount: fund.amount, currency: fund.currency, payee: buyer.address });
  assert.equal((await call(seller, deal(space))).phase, 'refunded');
  await call(buyer, { op: 'close', space });
});

test('unsuccessful recovery attempts are bounded per owner and do not block the other owner', async t => {
  const { config, buyer, seller, call, approved, reopen } = await simulated(t);
  const { fund, space } = await approved();
  const offline = config.escrowDir + '-offline';
  renameSync(config.escrowDir, offline);
  let retry;
  try {
    await call(buyer, fund);
    const { pending } = await call(seller, deal(space));
    retry = { op: 'reconcile', space, target: pending.reference };
    for (let i = 0; i < 32; i++) await call(buyer, retry);
    await assert.rejects(call(buyer, retry), limit);
    assert.deepEqual((await call(buyer, deal(space))).pending, pending);
  } finally {
    renameSync(offline, config.escrowDir);
  }
  reopen();
  await assert.rejects(call(buyer, retry), limit);
  await call(seller, retry);
  assert.equal((await call(seller, deal(space))).phase, 'funded');
});

test('a low trade disk blocks new funding but preserves a covered refund and closure', async t => {
  const { buyer, seller, call, approved } = await simulated(t);
  const { space, basis, fund } = await approved();
  const later = await approved();
  await call(buyer, fund);
  const low = t.mock.method(fs, 'statfsSync', () => ({ bavail: 100n, bsize: 4096n }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(call(buyer, later.fund), limit);
    assert.equal((await call(seller, deal(later.space))).pending, null);
    const { seq: request } = await call(seller, { ...basis, op: 'cancel' });
    await call(buyer, { ...basis, op: 'refund', request, amount: fund.amount,
      currency: fund.currency, payee: buyer.address });
    assert.equal((await call(seller, deal(space))).phase, 'refunded');
    await call(buyer, { op: 'close', space });
  } finally {
    low.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a damaged stored coverage flag cannot unlock formal work without the funding receipt', async t => {
  const site = await simulated(t);
  const { seller, call, approved } = site;
  const { space, basis } = await approved();
  offlineSql(site, "UPDATE deals SET snapshot = json_set(snapshot, '$.phase', 'funded')");
  await assert.rejects(call(seller, deal(space)), unavailable);
  await assert.rejects(call(seller, { ...basis, op: 'deliver', files: [], base: 0, note: 'Premature' }), unavailable);
  assert.equal((await call(seller, history(space))).events.at(-1).op, 'approve');
});
