import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateIdentity, newId } from '../../protocol/client.mjs';
import { openEscrow } from '../index.mjs';

const [buyer, seller, arbitrator, other] = (await Promise.all(Array.from({ length: 4 }, generateIdentity)))
  .map(identity => identity.address);
const invalid = { code: 'INVALID' };
const conflict = { code: 'CONFLICT' };
const offline = { code: 'UNAVAILABLE' };
const rules = 'trade-3.5';

function fixture(t, opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'trade-decision-'));
  const dir = join(base, 'ledger');
  const config = { dir, provider: newId(), arbitrator, rules, ...opts };
  const api = openEscrow({ ...config, mode: 'create' });
  const reopen = (overrides = {}) => openEscrow({ ...config, mode: 'existing', ...overrides });
  t.after(() => {
    api.close();
    rmSync(base, { force: true, recursive: true });
  });
  const fund = {
    provider: config.provider, ledger: api.id, space: newId(), agreement: newId() + newId(), reference: newId(),
    op: 'fund', buyer, seller, amount: 10000, currency: 'USD', plan: 'standard',
    escrowBps: 5000, platformBps: 5000, payment: 'bank', payout: 'bank', delivery: null,
  };
  const execute = { ...fund, op: 'execute', reference: newId(), delivery: 9, case: 11, decision: 15, sellerBps: 6000 };
  const refund = { ...fund, op: 'refund', reference: newId() };
  return { api, config, dir, reopen, fund, execute, refund };
}

function journal(dir, holds) {
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readOnly: true });
  try {
    const meta = db.prepare('SELECT * FROM ledger').get();
    assert.equal(meta.rules, rules);
    assert.ok(meta.arbitrator === arbitrator);
    assert.equal(meta.holds, holds);
    const rows = db.prepare('SELECT * FROM entries ORDER BY stage DESC').all();
    return rows.map(({ stage, space, reference, receipt, ...deltas }) => {
      assert.deepEqual(Object.keys(deltas), ['buyer','held','seller','escrow_fee','platform_fee','payment_fee','payout_fee']);
      assert.equal(Object.values(deltas).reduce((a, b) => a + b), 0);
      return [stage, ...Object.values(deltas)];
    });
  } finally {
    db.close();
  }
}

test('a decision ledger requires the same explicit mode, provider and human on every restart', t => {
  const { api, reopen, fund } = fixture(t);
  const held = api.settle(fund);
  api.close();
  assert.throws(() => reopen({ rules: undefined }), offline);
  assert.throws(() => reopen({ rules: undefined, arbitrator: undefined }), offline);
  for (const patch of [{ arbitrator: undefined }, { rules: 'trade-3.3' }, { rules: null }]) {
    assert.throws(() => reopen(patch), invalid);
  }
  for (const patch of [{ arbitrator: other }, { provider: newId() }]) {
    assert.throws(() => reopen(patch), { code: 'DENIED' });
  }
  const restored = reopen();
  assert.deepEqual(restored.lookup(fund.reference), held);
  restored.close();
  for (const human of [arbitrator, undefined]) {
    const legacy = fixture(t, { rules: undefined, arbitrator: human });
    assert.throws(() => legacy.reopen({ rules, arbitrator }), offline);
    legacy.api.settle(legacy.fund);
    assert.throws(() => legacy.api.settle(legacy.execute), invalid);
    assert.equal(legacy.api.lookup(legacy.execute.reference), null);
  }
});

test('one hold and one decision survive an outage, lost response and restart without an extra debit', t => {
  const { api, fund, execute, dir, refund, reopen } = fixture(t);
  assert.throws(() => api.settle(execute), conflict);
  const first = api.settle(fund);
  assert.equal(first.quote.buyerTotal, 10200);
  assert.equal(first.quote.sellerNet, 9800);
  assert.deepEqual(journal(dir, 1), [['fund', -10200, 9800, 0, 200, 200, 0, 0]]);
  renameSync(dir, dir + '-offline');
  assert.throws(() => api.settle(execute), offline);
  assert.throws(() => api.lookup(execute.reference), offline);
  renameSync(dir + '-offline', dir);
  assert.equal(api.lookup(execute.reference), null);
  api.settle(execute);
  api.close();
  const resumed = reopen();
  const result = resumed.lookup(execute.reference);
  assert.deepEqual(Object.keys(result), [...Object.keys(execute), 'quote', 'at', 'allocation']);
  assert.deepEqual(result.allocation, {
    buyerPrincipal: 4000, sellerPrincipal: 6000, keptEscrow: 120, keptPlatform: 120,
    keptPayment: 0, keptPayout: 0, buyerRefund: 4080, sellerPayout: 5880,
    buyerCost: 0, sellerCost: 0, buyerReturn: 4080, sellerReturn: 5880,
  });
  assert.deepEqual(resumed.settle(execute), result);
  assert.deepEqual(resumed.lookup(fund.reference), first);
  assert.throws(() => resumed.settle({ ...execute, sellerBps: 10000 }), conflict);
  assert.throws(() => resumed.settle({ ...execute, reference: newId(), decision: 17 }), conflict);
  assert.throws(() => resumed.settle(refund), conflict);
  resumed.close();
  assert.deepEqual(journal(dir, 0), [
    ['fund', -10200, 9800, 0, 200, 200, 0, 0],
    ['final', 4080, -9800, 5880, -80, -80, 0, 0],
  ]);
});

test('zero, full and odd-cent decisions balance without a delivery or any advance', t => {
  for (const share of [0, 10000, 5000]) {
    const { api, dir, fund, execute } = fixture(t);
    const pricing = { amount: 12375, platformBps: 7525, escrowBps: 3333, currency: 'EUR', payment: 'card', payout: 'fast' };
    const held = api.settle({ ...fund, ...pricing });
    const result = api.settle({ ...execute, ...pricing, delivery: 0, sellerBps: share });
    const { buyerReturn, sellerReturn, buyerCost, sellerCost } = result.allocation;
    assert.equal(buyerCost + sellerCost, 0);
    const expected = share === 0 ? [12733, 0] : share === 10000 ? [0, 12099] : [6366, 6050];
    assert.deepEqual([buyerReturn, sellerReturn], expected);
    const [first, last] = journal(dir, 0);
    assert.equal(last[2], -held.quote.sellerNet);
    assert.equal(last.slice(4).reduce((sum, n, i) => sum + n + first[i + 4], 0),
      held.quote.buyerTotal - buyerReturn - sellerReturn);
  }
});

test('legacy advances, extra decision fields and mismatched economic terms cannot reach the journal', t => {
  const { api, dir, fund, execute, refund, config } = fixture(t);
  api.settle(fund);
  const attempted = [
    { ...execute, decision: 11 }, { ...execute, delivery: 11 }, { ...execute, case: 0 },
    { ...execute, sellerBps: -0 }, { ...execute, sellerBps: 10001 }, { ...execute, decline: 14 },
    { ...execute, buyerReturn: 100 }, { ...execute, buyerDeposit: 100 }, { ...execute, proposal: 14 },
    { ...execute, proposal: 12, buyerDeposit: 100, sellerDeposit: 100 },
    { ...fund, op: 'deposit', reference: newId(), delivery: 9, case: 11, proposal: 12, payer: buyer, fee: 100 },
    { ...refund, case: 11, proposal: 12, buyerDeposit: 100, sellerDeposit: 0 },
    { ...fund, rules }, { ...execute, reason: 'Test' },
  ];
  for (const input of attempted) assert.throws(() => api.settle(input), invalid);
  for (const change of [{ agreement: newId() + newId() }, { amount: 10001 }, { seller: other },
    { platformBps: 5001 }, { currency: 'EUR' }, { payment: 'card' }]) {
    assert.throws(() => api.settle({ ...execute, ...change }), conflict);
  }
  // Exercise the child independently, without trusting the parent's input checks.
  function child(data) {
    const path = fileURLToPath(new URL('../ledger.mjs', import.meta.url));
    const result = spawnSync(process.execPath, ['--no-warnings', path], {
      env: {}, input: JSON.stringify({ ...config, mode: 'existing', ...data }),
      encoding: 'utf8', maxBuffer: 4096, timeout: 2000,
    });
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout);
  }
  const { result: binding } = child({});
  for (const settle of attempted.slice(-5)) assert.deepEqual(child({ binding, settle }), { error: 'INVALID' });
  assert.equal(api.lookup(execute.reference), null);
  const result = api.settle(refund);
  assert.deepEqual(Object.keys(result), [...Object.keys(refund), 'quote', 'at']);
  assert.throws(() => api.settle(execute), conflict);
  assert.deepEqual(journal(dir, 0), [
    ['fund', -10200, 9800, 0, 200, 200, 0, 0],
    ['final', 10200, -9800, 0, -200, -200, 0, 0],
  ]);
});
