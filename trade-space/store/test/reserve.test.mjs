import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { renameSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { checkUpload } from '../current.mjs';
import { grant, say } from './support.mjs';
import { deal, simulated, upload } from './simulation.mjs';

const MiB = 1024 ** 2;
const limit = { code: 'LIMIT' };
const fixture = t => simulated(t, { single: true });
const recent = space => ({ op: 'recent', space, before: 0 });
const capacity = async (site, space) => (await site.call(site.buyer, recent(space))).capacity;

async function fill(site, space, count) {
  const { call, buyer } = site;
  const page = await call(buyer, recent(space));
  for (let i = page.events.at(-1).seq; i < count; i++) await call(buyer, say(space, 'Additional note.'));
}

test('4,094 refuses a previously prepared funding request without a pending transfer or ledger call', async t => {
  const site = await fixture(t);
  const { call, buyer, run, prepare } = site;
  const { space, fund } = await site.approved();
  const signed = await prepare(buyer, fund);
  await fill(site, space, 4093);
  assert.equal((await capacity(site, space)).canFund, true);
  assert.equal((await call(buyer, say(space, 'One more instruction.'))).seq, 4094);
  const calls = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  try {
    assert.throws(() => run(signed), limit);
    assert.equal(calls.mock.callCount(), 0);
  } finally {
    calls.mock.restore();
    syncBuiltinESMExports();
  }
  site.reopen();
  const state = await call(buyer, deal(space));
  assert.equal(state.pending, null);
  assert.equal(state.funding, null);
  assert.deepEqual(await capacity(site, space), { eventsLeft: 2, spaceBytesLeft: 64 * MiB,
    providerBytesLeft: 4096 * MiB, reserved: false, canFund: false });
});

test('4,093 protects the direct seller upload across outage, controls, failed writes and restart', async t => {
  const site = await fixture(t);
  const { call, buyer, seller, agent, config } = site;
  const { space, basis, fund } = await site.approved('seller');
  await call(seller, grant(space, agent));
  await fill(site, space, 4093);
  const signed = await site.prepare(buyer, fund);
  const offline = config.escrowDir + '-offline';
  renameSync(config.escrowDir, offline);
  let request;
  try {
    request = site.run(signed);
    assert.equal(request.seq, 4094);
    assert.equal((await capacity(site, space)).reserved, true);
    await assert.rejects(call(buyer, say(space, 'Spend the reserved position.')), limit);
    await assert.rejects(call(seller, upload(space, 'Uncovered revision.')), limit);
  } finally { renameSync(offline, config.escrowDir); }
  const started = performance.now();
  site.reopen();
  assert.deepEqual(site.run(signed), request);
  const { pending } = await call(buyer, deal(space));
  await call(seller, { op: 'reconcile', space, target: pending.reference });
  const recoveredMs = Math.round(performance.now() - started);
  assert.equal((await call(buyer, deal(space))).funding.reference, pending.reference);
  assert.equal((await capacity(site, space)).eventsLeft, 0);
  await call(buyer, { ...basis, op: 'pause' });
  await call(buyer, { ...basis, op: 'resume' });
  site.reopen();
  const file = upload(space, Buffer.alloc(MiB, 65));
  await assert.rejects(call(agent, file, { as: seller.address }), limit);
  await assert.rejects(call(buyer, file), limit);
  await assert.rejects(call(seller, { ...file, base: 1 }), { code: 'CONFLICT' });
  assert.equal((await capacity(site, space)).reserved, true);
  const packet = await site.prepare(seller, file);
  const result = site.run(packet);
  assert.ok(result.seq > 4096);
  site.reopen();
  assert.deepEqual(site.run(packet), result);
  await assert.rejects(call(seller, { ...file, base: 1 }), limit);
  assert.deepEqual(await capacity(site, space), { eventsLeft: 0, spaceBytesLeft: 63 * MiB,
    providerBytesLeft: 4095 * MiB, reserved: false, canFund: false });
  const { seq: requestNumber } = await call(buyer, { ...basis, op: 'cancel' });
  await call(seller, { ...basis, op: 'refund', amount: fund.amount, currency: 'USD',
    payee: buyer.address, request: requestNumber });
  assert.equal((await call(buyer, deal(space))).phase, 'refunded');
  t.diagnostic(JSON.stringify({ recoveredMs, sellerUploadSeq: result.seq, bytes: MiB }));
});

test('the last MiB in a covered space survives another owner and an active delegate', async t => {
  const site = await fixture(t);
  const { buyer, seller, agent, call } = site;
  const { space, fund } = await site.approved();
  await call(seller, grant(space, agent));
  await call(buyer, fund);
  const file = upload(space, Buffer.alloc(MiB, 65));
  await call(agent, file, { as: seller.address });
  for (let base = 1; base < 63; base++) await call(buyer, { ...file, base });
  site.reopen();
  const last = upload(space, 'One more byte.');
  await assert.rejects(call(buyer, last), limit);
  await assert.rejects(call(agent, last, { as: seller.address }), limit);
  const before = await capacity(site, space);
  assert.ok(before.reserved && before.spaceBytesLeft === MiB);
  await call(seller, { ...file, base: 63 });
  const after = await capacity(site, space);
  assert.ok(!after.reserved && !after.spaceBytesLeft);
  await assert.rejects(call(seller, last), limit);
});

test('competing orders share disk headroom and a confirmed refund releases an unused reservation', async t => {
  const site = await fixture(t);
  const { buyer, seller, call } = site;
  const first = await site.approved();
  const second = await site.approved('seller');
  const packets = await Promise.all([first, second].map(order => site.prepare(buyer, order.fund)));
  // A private test process reports room above the intake margin for only one reservation.
  const blocks = t.mock.method(fs, 'statfsSync', () => ({ bavail: 133n * 256n + 128n, bsize: 4096n }));
  syncBuiltinESMExports();
  try {
    for (const order of [first, second]) assert.equal((await capacity(site, order.space)).canFund, true);
    site.run(packets[0]);
    assert.throws(() => site.run(packets[1]), limit);
    site.reopen();
    const next = await capacity(site, second.space);
    assert.ok(!next.canFund && !next.reserved && next.providerBytesLeft === 4095 * MiB);
    const { seq: request } = await call(buyer, { op: 'cancel', ...first.basis });
    await call(seller, { op: 'refund', ...first.basis, request, payee: buyer.address,
      amount: first.fund.amount, currency: 'USD' });
    assert.equal((await capacity(site, second.space)).providerBytesLeft, 4096 * MiB);
    site.run(packets[1]);
    assert.equal((await call(buyer, deal(second.space))).phase, 'funded');
    assert.equal((await capacity(site, second.space)).reserved, true);
  } finally {
    blocks.mock.restore();
    syncBuiltinESMExports();
  }
});

test('provider byte accounting refuses a competing byte at the exact shared boundary', () => {
  // Exercise the production quota calculation on a tiny, independent accounting fixture.
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE provider(bytes INTEGER); CREATE TABLE reservations(space TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO provider VALUES(?)').run(4094 * MiB);
    db.exec("INSERT INTO reservations VALUES('first'),('second')");
    const sql = statement => db.prepare(statement);
    const row = { space: 'first', bytes: 0 };
    assert.throws(() => checkUpload(sql, row, 1), limit);
    assert.throws(() => checkUpload(sql, { ...row, space: 'third' }, 1), limit);
    db.exec("DELETE FROM reservations WHERE space='first'");
    checkUpload(sql, row, MiB);
    db.prepare('UPDATE provider SET bytes=bytes+?').run(MiB);
    assert.throws(() => checkUpload(sql, row, 1), limit);
  } finally { db.close(); }
});
