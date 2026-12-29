import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateIdentity, newId } from '../../protocol/client.mjs';
import { openEscrow } from '../index.mjs';

const conflict = { code: 'CONFLICT' };
const unavailable = { code: 'UNAVAILABLE' };
const invalid = { code: 'INVALID' };
const [buyer, seller, arbitrator, other] = (await Promise.all(Array.from({ length: 4 }, generateIdentity)))
  .map(identity => identity.address);

function fixture(t, useReview = true) {
  const base = mkdtempSync(join(tmpdir(), 'review-'));
  const dir = join(base, 'book');
  const config = { dir, provider: newId(), ...(useReview ? { arbitrator } : {}) };
  const open = (patch = {}) => openEscrow({ ...config, mode: 'existing', ...patch });
  const api = openEscrow({ ...config, mode: 'create' });
  t.after(() => {
    api.close();
    rmSync(base, { recursive: true, force: true });
  });
  const fund = {
    provider: config.provider, ledger: api.id, space: newId(), agreement: newId() + newId(), reference: newId(),
    op: 'fund', buyer, seller, amount: 10000, currency: 'USD', plan: 'standard',
    escrowBps: 5000, platformBps: 5000, payment: 'bank', payout: 'bank', delivery: null,
  };
  const basis = { ...fund, delivery: 8, case: 10, proposal: 12 };
  const deposit = payer => ({ ...basis, reference: newId(), op: 'deposit', payer, fee: 100 });
  const execute = {
    ...basis, reference: newId(), op: 'execute', decision: 19, sellerBps: 6000, buyerDeposit: 100, sellerDeposit: 100,
  };
  const mediated = { ...execute, decision: 12, buyerDeposit: 0, sellerDeposit: 0 };
  const refund = { ...fund, op: 'refund', reference: newId() };
  return { dir, open, api, fund, deposit, execute, mediated, refund };
}

// Independently inspect the account movements, without using the pricing helpers.
function postings(dir, holds = 0) {
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT holds FROM ledger').get().holds, holds);
    const rows = db.prepare(`SELECT stage,buyer,held,seller,escrow_fee,platform_fee,payment_fee,payout_fee,
        buyer_deposit,seller_deposit,arbitration_fee FROM entries`).all();
    for (const { stage, ...deltas } of rows) assert.equal(Object.values(deltas).reduce((a, b) => a + b), 0);
    return Object.fromEntries(rows.map(({ stage, ...deltas }) => [stage, Object.values(deltas)]));
  } finally {
    db.close();
  }
}

test('both modes retain their own schemas, operator bindings and ordinary receipt shapes', t => {
  const legacy = fixture(t, false);
  const reviewed = fixture(t);
  assert.throws(() => legacy.open({ arbitrator }), unavailable);
  assert.throws(() => reviewed.open({ arbitrator: undefined }), unavailable);
  assert.throws(() => reviewed.open({ arbitrator: other }), { code: 'DENIED' });
  assert.throws(() => reviewed.open({ arbitrator: null }), invalid);
  assert.throws(() => reviewed.api.settle({ ...reviewed.fund, seller: arbitrator }), { code: 'DENIED' });
  for (const book of [legacy, reviewed]) {
    const { api, fund, refund } = book;
    const first = api.settle(fund);
    assert.deepEqual(Object.keys(first), [...Object.keys(fund), 'quote', 'at']);
    assert.throws(() => legacy.api.settle(legacy.deposit(seller)), invalid);
    const final = api.settle(refund);
    assert.deepEqual(Object.keys(final), [...Object.keys(refund), 'quote', 'at']);
    const restart = book.open();
    assert.deepEqual(restart.lookup(refund.reference), final);
    restart.close();
  }
});

test('the proposal alone releases the agreed share without a review charge, even with no delivery', t => {
  const { api, dir, fund, mediated, execute, deposit } = fixture(t);
  api.settle(fund);
  assert.throws(() => api.settle(execute), conflict);
  const paid = api.settle({ ...mediated, delivery: 0 });
  assert.equal(paid.allocation.buyerReturn, 4080);
  assert.equal(paid.allocation.sellerReturn, 5880);
  assert.deepEqual(postings(dir), {
    fund: [-10200, 9800, 0, 200, 200, 0, 0, 0, 0, 0],
    final: [4080, -9800, 5880, -80, -80, 0, 0, 0, 0, 0],
  });
  assert.throws(() => api.settle(deposit(buyer)), conflict);
  assert.throws(() => api.settle({ ...mediated, reference: newId() }), conflict);
});

test('lost deposit and ruling results recover by reference across restarts and a real outage', t => {
  const { api, dir, open, fund, deposit, execute, refund } = fixture(t);
  const first = deposit(seller);
  const second = deposit(buyer);
  assert.throws(() => api.settle(first), conflict);
  api.settle(fund);
  api.settle(first);
  api.close();
  const resumed = open();
  const saved = resumed.lookup(first.reference);
  assert.deepEqual(resumed.settle(first), saved);
  assert.throws(() => resumed.settle(deposit(seller)), conflict);
  assert.throws(() => resumed.settle({ ...first, payer: buyer }), conflict);
  assert.throws(() => resumed.settle(execute), conflict);
  renameSync(dir, dir + '-away');
  assert.throws(() => resumed.settle(second), unavailable);
  assert.throws(() => resumed.lookup(second.reference), unavailable);
  renameSync(dir + '-away', dir);
  assert.equal(resumed.lookup(second.reference), null);
  resumed.settle(second);
  assert.equal(Object.keys(postings(dir, 1)).length, 3);
  resumed.settle(execute);
  resumed.close();
  const after = open();
  const paid = after.lookup(execute.reference);
  assert.deepEqual(after.settle(execute), paid);
  assert.deepEqual(after.settle(first), saved);
  assert.equal(paid.allocation.buyerReturn, 4120);
  assert.equal(paid.allocation.sellerReturn, 5940);
  assert.throws(() => after.settle({ ...execute, sellerBps: 0 }), conflict);
  assert.throws(() => after.settle({ ...refund, case: 10, proposal: 12, buyerDeposit: 100, sellerDeposit: 100 }), conflict);
  after.close();
  assert.deepEqual(postings(dir), {
    fund: [-10200, 9800, 0, 200, 200, 0, 0, 0, 0, 0],
    buyer_deposit: [-100, 0, 0, 0, 0, 0, 0, 100, 0, 0],
    seller_deposit: [0, 0, -100, 0, 0, 0, 0, 0, 100, 0],
    final: [4120, -9800, 5940, -80, -80, 0, 0, -100, -100, 100],
  });
});

test('a joint refund reverses every debit and fee after one or both advances', t => {
  for (const payers of [[buyer], [seller], [buyer, seller]]) {
    const { api, dir, fund, deposit, refund, execute } = fixture(t);
    const rates = { amount: 12375, plan: 'flat', payment: 'card', payout: 'fast', currency: 'EUR' };
    const funding = api.settle({ ...fund, ...rates });
    for (const payer of payers) api.settle({ ...deposit(payer), ...rates });
    const buyerDeposit = payers.includes(buyer) ? 100 : 0;
    const sellerDeposit = payers.includes(seller) ? 100 : 0;
    const request = { ...refund, ...rates, case: 10, proposal: 12, buyerDeposit, sellerDeposit };
    assert.throws(() => api.settle({ ...refund, ...rates }), conflict);
    assert.throws(() => api.settle({ ...request, proposal: 13 }), conflict);
    const receipt = api.settle(request);
    assert.equal(receipt.allocation.buyerReturn, funding.quote.buyerTotal + buyerDeposit);
    assert.equal(receipt.allocation.sellerReturn, sellerDeposit);
    assert.deepEqual(api.settle(request), receipt);
    assert.throws(() => api.settle({ ...execute, ...rates }), conflict);
    const rows = Object.values(postings(dir));
    assert.equal(rows.length, 2 + payers.length);
    for (let i = 0; i < 10; i++) assert.equal(rows.reduce((sum, row) => sum + row[i], 0), 0);
  }
});

test('the ledger rejects a new case, mismatched economics, missing deposits and stray personal fields', t => {
  const { api, fund, deposit, execute, mediated, refund } = fixture(t);
  api.settle(fund);
  for (const change of [{ payer: other }, { fee: 99 }, { reason: 'Text' }, { evidence: [] },
    { delivery: 10 }, { delivery: -0 }, { case: 0 }, { proposal: 10 }]) {
    assert.throws(() => api.settle({ ...deposit(buyer), ...change }), invalid);
  }
  for (const change of [{ decline: 17 }, { decision: 11 }, { decision: 12 }, { sellerBps: 10001 },
    { buyerDeposit: 0 }, { sellerDeposit: 90 }, { allocation: {} }, { sellerReturn: 0 }]) {
    assert.throws(() => api.settle({ ...execute, ...change }), invalid);
  }
  api.settle(deposit(buyer));
  assert.throws(() => api.settle({ ...fund, op: 'release', delivery: 8, reference: newId() }), conflict);
  assert.throws(() => api.settle(mediated), conflict);
  assert.throws(() => api.settle({ ...refund, case: 10, proposal: 12, buyerDeposit: 0, sellerDeposit: 100 }), conflict);
  const changes = [{ delivery: 7 }, { case: 9 }, { proposal: 13 }, { amount: 10001 },
    { currency: 'EUR' }, { buyer: other }, { agreement: newId() + newId() }];
  for (const change of changes) assert.throws(() => api.settle({ ...deposit(seller), ...change }), conflict);
  api.settle(deposit(seller));
  for (const change of changes) assert.throws(() => api.settle({ ...execute, ...change }), conflict);
  assert.throws(() => api.settle(mediated), conflict);
  assert.equal(api.settle(execute).op, 'execute');
});
