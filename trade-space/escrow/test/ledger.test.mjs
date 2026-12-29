import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateIdentity, newId } from '../../protocol/client.mjs';
import { openEscrow } from '../index.mjs';

const invalid = { code: 'INVALID', message: 'INVALID' };
const denied = { code: 'DENIED', message: 'DENIED' };
const conflict = { code: 'CONFLICT', message: 'CONFLICT' };
const offline = { code: 'UNAVAILABLE', message: 'UNAVAILABLE' };
const buyer = (await generateIdentity()).address;
const seller = (await generateIdentity()).address;

function fixture(t, arbitrator, rules) {
  const base = mkdtempSync(join(tmpdir(), 'escrow-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const provider = newId();
  const dir = join(base, 'ledger');
  const file = join(dir, 'ledger.sqlite');
  const create = () => openEscrow({ dir, mode: 'create', provider, arbitrator, rules });
  const existing = () => openEscrow({ dir, mode: 'existing', provider, arbitrator, rules });
  const api = create();
  t.after(() => api.close());
  const hold = {
    provider, ledger: api.id, space: newId(), agreement: newId() + newId(), reference: newId(),
    op: 'fund', buyer, seller, amount: 12375, currency: 'EUR', plan: 'standard',
    escrowBps: 3333, platformBps: 7525, payment: 'card', payout: 'fast', delivery: null,
  };
  const release = { ...hold, op: 'release', delivery: 14, reference: newId() };
  const refund = { ...hold, op: 'refund', reference: newId() };
  return { api, base, provider, dir, file, create, existing, hold, release, refund };
}

function journal(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT buyer,held,seller,escrow_fee,platform_fee,payment_fee,payout_fee
      FROM entries ORDER BY stage DESC`).all();
    assert.equal(db.prepare('SELECT holds FROM ledger').get().holds, 0);
    return rows.map(row => Object.values(row));
  } finally {
    db.close();
  }
}

test('a lost hold or payout response resolves to one immutable receipt and one balanced entry', t => {
  const { api, existing, hold, release, refund, file, dir } = fixture(t);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(api.id, /^[0-9a-f]{32}$/);
  assert.equal(api.lookup(hold.reference), null);
  const expected = {
    escrowFee: 248, platformFee: 200, paymentFee: 124, payoutFee: 62,
    buyerEscrow: 83, buyerPlatform: 151, buyerTotal: 12733, sellerNet: 12099,
  };
  const first = api.settle(hold);
  assert.ok(Number.isSafeInteger(first.at) && first.at > 0);
  assert.deepEqual(first, { ...hold, quote: expected, at: first.at });
  const original = structuredClone(first);
  first.quote.buyerTotal = 0;
  assert.deepEqual(api.lookup(hold.reference), original);
  api.close();
  api.close();
  assert.throws(() => api.lookup(hold.reference), offline);
  assert.throws(() => api.settle(release), offline);
  const reopened = existing();
  assert.equal(reopened.id, api.id);
  assert.deepEqual(reopened.settle(Object.fromEntries(Object.entries(hold).reverse())), original);
  reopened.settle(release);
  reopened.close();
  const recovered = existing();
  const paid = recovered.lookup(release.reference);
  assert.deepEqual(paid, { ...release, quote: expected, at: paid.at });
  assert.deepEqual(recovered.settle(release), paid);
  assert.deepEqual(recovered.settle(hold), original);
  assert.throws(() => recovered.settle(refund), conflict);
  assert.throws(() => recovered.settle({ ...release, delivery: 15 }), conflict);
  assert.throws(() => recovered.settle({ ...release, reference: newId() }), conflict);
  assert.equal(recovered.lookup(refund.reference), null);
  recovered.close();
  assert.deepEqual(journal(file), [
    [-12733, 12099, 0, 248, 200, 124, 62],
    [0, -12099, 12099, 0, 0, 0, 0],
  ]);
});

test('refund reverses the entire original charge exactly once, including both channel fees', t => {
  const { api, hold, release, refund, file } = fixture(t);
  const plan = { plan: 'flat', currency: 'CNY', escrowBps: 2500, platformBps: 7500 };
  const first = api.settle({ ...hold, ...plan });
  assert.equal(first.quote.buyerTotal, 12774);
  assert.equal(first.quote.sellerNet, 11888);
  const reversed = api.settle({ ...refund, ...plan });
  assert.deepEqual(api.lookup(refund.reference), reversed);
  assert.deepEqual(api.settle({ ...refund, ...plan }), reversed);
  assert.throws(() => api.settle({ ...refund, ...plan, reference: newId() }), conflict);
  assert.throws(() => api.settle({ ...release, ...plan }), conflict);
  assert.throws(() => api.settle({ ...hold, ...plan, reference: newId() }), conflict);
  assert.deepEqual(journal(file), [
    [-12774, 11888, 0, 500, 200, 124, 62],
    [12774, -11888, 0, -500, -200, -124, -62],
  ]);
});

test('every economic term and party must match the unique original hold', t => {
  const { api, hold, release, refund } = fixture(t);
  assert.throws(() => api.settle(release), conflict);
  assert.throws(() => api.settle(refund), conflict);
  const first = api.settle(hold);
  assert.throws(() => api.settle({ ...hold, reference: newId() }), conflict);
  assert.throws(() => api.settle({ ...hold, space: newId() }), conflict);
  assert.throws(() => api.settle({ ...refund, reference: hold.reference }), conflict);
  for (const change of [
    { agreement: newId() + newId() }, { amount: hold.amount + 1 }, { currency: 'USD' },
    { plan: 'flat' }, { escrowBps: 3334 }, { platformBps: 7526 }, { payment: 'bank' },
    { payout: 'bank' }, { buyer: seller, seller: buyer }, { space: newId() },
  ]) assert.throws(() => api.settle({ ...release, ...change }), conflict);
  assert.deepEqual(api.lookup(hold.reference), first);
  assert.equal(api.lookup(release.reference), null);
  assert.equal(api.settle(release).op, 'release');
});

test('reject unknown fields, non-scalar values, bad versions, unsafe numbers and wrong bindings', t => {
  const { api, hold, release } = fixture(t);
  for (const change of [
    { op: 'other' }, { agreement: 'x'.repeat(64) }, { reference: 'F'.repeat(32) },
    { delivery: 0 }, { delivery: 1 }, { buyer: seller }, { buyer: [] }, { seller: null },
    { ledger: undefined }, { provider: 123 }, { space: '' }, { amount: 0 }, { amount: '10000' },
    { amount: 1e9 + 1 }, { amount: 0.5 }, { currency: 'usd' }, { plan: 'free' },
    { payment: undefined }, { escrowBps: -0 }, { platformBps: 10001 }, { payee: buyer },
    { signature: undefined }, { quote: {} }, { at: 123 }, { [Symbol()]: true },
  ]) assert.throws(() => api.settle({ ...hold, ...change }), invalid);
  for (const delivery of [0, null, -1, 2 ** 53]) {
    assert.throws(() => api.settle({ ...release, delivery }), invalid);
  }
  const accessor = Object.defineProperty({ ...hold }, 'buyer', { get() { throw new Error('unexpected access'); } });
  for (const input of [null, [], accessor, new Proxy(hold, {})]) assert.throws(() => api.settle(input), invalid);
  for (const change of [{ ledger: newId() }, { provider: newId() }]) {
    assert.throws(() => api.settle({ ...hold, ...change }), denied);
  }
  assert.throws(() => api.lookup('not a reference'), invalid);
  assert.equal(api.lookup(hold.reference), null);
});

test('taking the ledger offline, swapping it or restoring a copy cannot authorize a second payment', t => {
  const { api, hold, release, create, existing, dir, file, provider } = fixture(t);
  const original = api.settle(hold);
  const away = dir + '-away';
  renameSync(dir, away);
  assert.throws(() => api.lookup(release.reference), offline);
  assert.throws(() => api.settle(release), offline);
  assert.throws(existing, offline);
  assert.equal(existsSync(dir), false);
  const replacement = create();
  assert.notEqual(replacement.id, api.id);
  assert.throws(() => api.settle(hold), offline);
  assert.throws(() => api.lookup(hold.reference), offline);
  assert.equal(replacement.lookup(hold.reference), null);
  replacement.close();
  renameSync(dir, dir + '-replacement');
  renameSync(away, dir);
  assert.deepEqual(api.lookup(hold.reference), original);
  assert.throws(() => openEscrow({ dir, mode: 'existing', provider: newId() }), denied);
  assert.throws(create, conflict);
  const other = file + '-away';
  renameSync(file, other);
  assert.throws(() => api.lookup(release.reference), offline);
  assert.equal(existsSync(file), false);
  copyFileSync(other, file);
  assert.throws(() => api.lookup(hold.reference), offline);
  unlinkSync(file);
  renameSync(other, file);
  assert.equal(api.lookup(release.reference), null);
  assert.equal(api.settle(release).provider, provider);
});

test('reject unsafe storage, leftover files, unrelated databases and broken recovery state', t => {
  const { api, base, dir, file, provider, existing } = fixture(t);
  const other = join(base, 'other');
  const open = mode => openEscrow({ dir: other, provider, mode });
  assert.throws(() => open('wrong'), invalid);
  assert.throws(() => open('existing'), offline);
  assert.equal(existsSync(other), false);
  symlinkSync(dir, other);
  assert.throws(() => open('existing'), offline);
  unlinkSync(other);
  mkdirSync(other, { mode: 0o700 });
  writeFileSync(join(other, 'ledger.sqlite'), 'unrelated', { mode: 0o600 });
  assert.throws(() => open('create'), conflict);
  assert.throws(() => open('existing'), offline);
  assert.equal(statSync(join(other, 'ledger.sqlite')).size, 9);
  chmodSync(dir, 0o750);
  assert.throws(existing, offline);
  chmodSync(dir, 0o700);
  chmodSync(file, 0o640);
  assert.throws(() => api.lookup(newId()), offline);
  chmodSync(file, 0o600);
  linkSync(file, file + '-alias');
  assert.throws(existing, offline);
  unlinkSync(file + '-alias');
  for (const suffix of ['-shm', '-wal', '-journal']) {
    symlinkSync(file, file + suffix);
    assert.throws(() => api.lookup(newId()), offline);
    unlinkSync(file + suffix);
  }
  assert.equal(api.lookup(newId()), null);
  assert.deepEqual(readdirSync(dir), ['ledger.sqlite']);
});

test('a busy database yields uncertainty, then an unchanged reference can be checked and recovered', t => {
  const { api, hold, file } = fixture(t);
  const lock = new DatabaseSync(file);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.throws(() => api.lookup(hold.reference), offline);
    assert.throws(() => api.settle(hold), offline);
  } finally {
    lock.close();
  }
  assert.equal(api.lookup(hold.reference), null);
  const result = api.settle(hold);
  assert.deepEqual(api.lookup(hold.reference), result);
});

async function race(api, context, payout, refund) {
  const entry = fileURLToPath(new URL('../ledger.mjs', import.meta.url));
  const opening = spawnSync(process.execPath, ['--no-warnings', entry], {
    input: JSON.stringify({ ...context, mode: 'existing' }), env: {}, encoding: 'utf8',
    timeout: 2000, maxBuffer: 4096,
  });
  const binding = JSON.parse(opening.stdout).result;
  async function submit(value) {
    const processHandle = spawn(process.execPath, ['--no-warnings', entry], {
      env: {}, timeout: 3000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    });
    const exited = once(processHandle, 'close');
    let response = '';
    processHandle.stdout.on('data', chunk => { response += chunk; });
    processHandle.stdin.end(JSON.stringify({ ...context, mode: 'existing', binding, settle: value }));
    assert.equal((await exited)[0], 0);
    return JSON.parse(response);
  }
  const results = await Promise.all([submit(payout), submit(refund)]);
  assert.equal(results.filter(item => item.result).length, 1);
  assert.equal(results.filter(item => item.error === 'CONFLICT' || item.error === 'UNAVAILABLE').length, 1);
  const finished = results.find(item => item.result).result;
  const other = finished.op === payout.op ? refund : payout;
  assert.deepEqual(api.lookup(finished.reference), finished);
  assert.equal(api.lookup(other.reference), null);
  assert.throws(() => api.settle(other), conflict);
}

test('competing independent writers can commit only one final outcome', async t => {
  const { api, dir, provider, hold, release, refund, file } = fixture(t);
  api.settle(hold);
  await race(api, { dir, provider }, release, refund);
  assert.equal(journal(file).length, 2);
});

test('a joint refund racing a formal ruling cannot spend the advances twice', async t => {
  const arbitrator = (await generateIdentity()).address;
  const { api, dir, provider, hold, refund, file } = fixture(t, arbitrator);
  const basis = { case: 16, proposal: 18 };
  const totals = { buyerDeposit: 100, sellerDeposit: 100 };
  api.settle(hold);
  for (const payer of [buyer, seller]) {
    api.settle({ ...hold, ...basis, op: 'deposit', delivery: 14, payer, fee: 100, reference: newId() });
  }
  const execute = { ...hold, ...basis, ...totals, op: 'execute', reference: newId(),
    delivery: 14, decision: 25, sellerBps: 6000 };
  await race(api, { dir, provider, arbitrator }, execute, { ...refund, ...basis, ...totals });
  assert.equal(journal(file).length, 4);
});

test('a single decision and a mutual refund compete for one final posting without advances', async t => {
  const arbitrator = (await generateIdentity()).address;
  const rules = 'trade-3.5';
  const { api, dir, provider, hold, refund, file } = fixture(t, arbitrator, rules);
  api.settle(hold);
  const execute = {
    ...hold, op: 'execute', reference: newId(), delivery: 0, case: 12, decision: 15, sellerBps: 6000,
  };
  await race(api, { dir, provider, arbitrator, rules }, execute, refund);
  assert.equal(journal(file).length, 2);
});

test('the service cannot report a damaged journal row as a successful receipt', t => {
  const { api, hold, file } = fixture(t);
  api.settle(hold);
  const db = new DatabaseSync(file);
  try {
    db.exec('UPDATE entries SET buyer=buyer-1,held=held+1');
  } finally {
    db.close();
  }
  assert.throws(() => api.lookup(hold.reference), offline);
  assert.throws(() => api.settle(hold), offline);
});

test('the separate process bounds raw input and validates instructions independently of the parent', t => {
  const { api, dir, provider, hold } = fixture(t);
  function call(input) {
    const path = fileURLToPath(new URL('../ledger.mjs', import.meta.url));
    const child = spawnSync(process.execPath, ['--no-warnings', path],
      { env: {}, input, encoding: 'utf8', maxBuffer: 4096, timeout: 2000 });
    assert.equal(child.status, 0);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  }
  assert.deepEqual(call(' '.repeat(8193)), { error: 'LIMIT' });
  assert.deepEqual(call('{"mode":"create","mode":"existing"}'), { error: 'INVALID' });
  const start = call(JSON.stringify({ dir, provider, mode: 'existing' }));
  assert.equal(start.result.id, api.id);
  const context = { dir, provider, mode: 'existing', binding: start.result };
  assert.deepEqual(call(JSON.stringify({ ...context, lookup: hold.reference, extra: true })), { error: 'INVALID' });
  for (const extra of [{ payment: 'other' }, { instructions: 'ignored' }, { delivery: 1 }]) {
    assert.deepEqual(call(JSON.stringify({ ...context, settle: { ...hold, ...extra } })), { error: 'INVALID' });
  }
  assert.deepEqual(call(JSON.stringify({ ...context, settle: { ...hold, ledger: newId() } })), { error: 'DENIED' });
  assert.equal(api.lookup(hold.reference), null);
});
