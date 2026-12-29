// Private, single-request simulation process. No network endpoint or customer key material.
import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, statfsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { allocation, allocation35, isAddress, quote } from '../protocol/client.mjs';
import { parseJSON } from '../protocol/verify.mjs';
import { instruction } from './index.mjs';

const application = 0x45573332;
const maxBytes = 2 * 1024 ** 3;
const reserve = 128 * 1024 ** 2;
const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

function check(ok, code = 'UNAVAILABLE') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function hasAdvances(ledger) {
  return Boolean(ledger.arbitrator) && ledger.rules === undefined;
}

function budget(path, bytes, holds, advances) {
  const { bavail, bsize } = statfsSync(path, { bigint: true });
  const needed = reserve + 16_384 * (holds + 1) * (advances ? 3 : 1);
  check(bytes <= maxBytes - needed && bavail * bsize >= BigInt(needed), 'LIMIT');
}

function privateFile(dir, create, binding, advances) {
  check(typeof dir === 'string' && isAbsolute(dir), 'INVALID');
  const path = join(dir, 'ledger.sqlite');
  const uid = BigInt(process.geteuid());
  function inspect(name, folder = false) {
    const info = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!info) return;
    check(info.uid === uid && (info.mode & 0o7777n) === (folder ? 0o700n : 0o600n));
    check(folder ? info.isDirectory() : info.isFile() && info.nlink === 1n && info.size <= maxBytes);
    return info;
  }

  if (create && !inspect(dir, true)) mkdirSync(dir, { mode: 0o700 });
  const folder = inspect(dir, true);
  check(folder);
  if (create) {
    const listing = opendirSync(dir);
    try { check(!listing.readSync(), 'CONFLICT'); }
    finally { listing.closeSync(); }
    budget(dir, 0, 0, advances);
    closeSync(openSync(path, 'wx', 0o600));
  }
  const file = inspect(path);
  check(file && (create || file.size > 0n));
  const files = [folder.dev, folder.ino, file.dev, file.ino].join(':');
  if (binding) check(binding.files === files);
  function current() {
    const parent = inspect(dir, true);
    const db = inspect(path);
    check(parent && db && [parent.dev, parent.ino, db.dev, db.ino].join(':') === files);
    check(!inspect(path + '-wal') && !inspect(path + '-shm'));
    inspect(path + '-journal');
  }
  current();
  return { path, files, current };
}

function initialize(db, { provider, arbitrator, rules }, version) {
  const authority = arbitrator ? ', arbitrator TEXT NOT NULL' : '';
  const ruleColumn = rules ? ", rules TEXT NOT NULL CHECK(rules='trade-3.5')" : '';
  const advances = version === 2;
  const extraColumns = advances ? `
      buyer_deposit INTEGER NOT NULL, seller_deposit INTEGER NOT NULL,
      arbitration_fee INTEGER NOT NULL,` : '';
  const extraStages = advances ? ",'buyer_deposit','seller_deposit'" : '';
  const extraBalance = advances ? '+buyer_deposit+seller_deposit+arbitration_fee' : '';
  db.exec(`
    PRAGMA application_id=${application};
    PRAGMA user_version=${version};
    CREATE TABLE ledger (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      provider TEXT NOT NULL, id TEXT NOT NULL, holds INTEGER NOT NULL CHECK(holds>=0)${authority}${ruleColumn}
    ) STRICT;
    CREATE TABLE entries (
      reference TEXT PRIMARY KEY, space TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('fund','final'${extraStages})),
      receipt TEXT NOT NULL CHECK(length(receipt)<=2048),
      buyer INTEGER NOT NULL, held INTEGER NOT NULL, seller INTEGER NOT NULL,
      escrow_fee INTEGER NOT NULL, platform_fee INTEGER NOT NULL,
      payment_fee INTEGER NOT NULL, payout_fee INTEGER NOT NULL,${extraColumns}
      UNIQUE(space,stage),
      CHECK(buyer+held+seller+escrow_fee+platform_fee+payment_fee+payout_fee${extraBalance}=0)
    ) STRICT, WITHOUT ROWID;
  `);
  const ledger = randomBytes(16).toString('hex');
  check(ledger !== provider);
  if (rules) db.prepare('INSERT INTO ledger VALUES(1,?,?,0,?,?)').run(provider, ledger, arbitrator, rules);
  else if (arbitrator) db.prepare('INSERT INTO ledger VALUES(1,?,?,0,?)').run(provider, ledger, arbitrator);
  else db.prepare('INSERT INTO ledger VALUES(1,?,?,0)').run(provider, ledger);
}

function receiptFor(value, at, rules) {
  const receipt = { ...value, quote: quote(value), at };
  if (value.op === 'execute' && rules === 'trade-3.5') {
    receipt.allocation = allocation35(value, value.sellerBps);
  } else if (value.op === 'execute' || (value.op === 'refund' && value.case !== undefined)) {
    receipt.allocation = allocation(value, value.sellerBps ?? 0, value.buyerDeposit, value.sellerDeposit,
      value.op === 'execute' && value.decision > value.proposal);
  }
  return receipt;
}

function stageOf(value) {
  if (value.op === 'deposit') return value.payer === value.buyer ? 'buyer_deposit' : 'seller_deposit';
  return value.op === 'fund' ? 'fund' : 'final';
}

// Each receipt and all its account changes occupy one balanced journal row.
function entry(receipt, ledger) {
  const { reference, space, op, quote: q, allocation: split } = receipt;
  const stage = stageOf(receipt);
  const row = {
    reference, space, stage, receipt: JSON.stringify(receipt),
    buyer: 0, held: 0, seller: 0, escrow_fee: 0, platform_fee: 0, payment_fee: 0, payout_fee: 0,
  };
  if (hasAdvances(ledger)) Object.assign(row, { buyer_deposit: 0, seller_deposit: 0, arbitration_fee: 0 });
  if (op === 'deposit') {
    row[stage] = receipt.fee;
    row[receipt.payer === receipt.buyer ? 'buyer' : 'seller'] = -receipt.fee;
  } else if (split) {
    row.buyer = split.buyerReturn;
    row.held = -q.sellerNet;
    row.seller = split.sellerReturn;
    row.escrow_fee = split.keptEscrow - q.escrowFee;
    row.platform_fee = split.keptPlatform - q.platformFee;
    row.payment_fee = split.keptPayment - q.paymentFee;
    row.payout_fee = split.keptPayout - q.payoutFee;
    if (hasAdvances(ledger)) {
      row.buyer_deposit = 0 - receipt.buyerDeposit;
      row.seller_deposit = 0 - receipt.sellerDeposit;
      row.arbitration_fee = split.buyerCost + split.sellerCost;
    }
  } else if (op === 'release') {
    row.held = -q.sellerNet;
    row.seller = q.sellerNet;
  } else {
    // A plain refund is the exact inverse of the original hold.
    const sign = op === 'fund' ? 1 : -1;
    row.buyer = -sign * q.buyerTotal;
    row.held = sign * q.sellerNet;
    row.escrow_fee = sign * q.escrowFee || 0;
    row.platform_fee = sign * q.platformFee;
    row.payment_fee = sign * q.paymentFee || 0;
    row.payout_fee = sign * q.payoutFee || 0;
  }
  return row;
}

function recorded(row, ledger) {
  try {
    const { quote: saved, allocation: split, at, ...fields } = parseJSON(row.receipt);
    const value = instruction(fields, ledger.arbitrator, ledger.rules);
    check(value.ledger === ledger.id && value.provider === ledger.provider);
    check(Number.isSafeInteger(at) && at > 0);
    const result = receiptFor(value, at, ledger.rules);
    check(same(result.quote, saved) && same(result.allocation, split));
    check(same(entry(result, ledger), { ...row }));
    return result;
  } catch {
    check(false);
  }
}

// A hold fixes every economic field. Only the reference, operation and delivery
// change, with additional case data permitted under the pinned rules.
function matches(hold, value) {
  const { op, reference, delivery, quote, at, ...fixed } = hold;
  return Object.entries(fixed).every(([key, expected]) => value[key] === expected);
}

function allowed(state, value, code) {
  check(!state.final && !state[stageOf(value)], code);
  if (value.op === 'fund') return;
  check(state.fund && matches(state.fund, value), code);
  const first = state.buyer_deposit ?? state.seller_deposit;
  if (first) {
    check(first.case === value.case && first.proposal === value.proposal, code);
    if (value.op !== 'refund') check(first.delivery === value.delivery, code);
  }
  if (Object.hasOwn(value, 'buyerDeposit')) {
    check(value.buyerDeposit === (state.buyer_deposit?.fee ?? 0)
      && value.sellerDeposit === (state.seller_deposit?.fee ?? 0), code);
  }
}

// Recheck at most four related postings, including on recovery after a lost reply.
function history(db, ledger, space) {
  const rows = db.prepare('SELECT * FROM entries WHERE space=? LIMIT 5').all(space);
  check(rows.length <= (hasAdvances(ledger) ? 4 : 2));
  const byStage = new Map(rows.map(row => [row.stage, row]));
  const state = {};
  for (const stage of ['fund', 'buyer_deposit', 'seller_deposit', 'final']) {
    if (!byStage.has(stage)) continue;
    const receipt = recorded(byStage.get(stage), ledger);
    allowed(state, receipt, 'UNAVAILABLE');
    state[stage] = receipt;
  }
  check(Object.keys(state).length === rows.length);
  return state;
}

function settle(db, path, ledger, value, state, previous) {
  check(value.ledger === ledger.id && value.provider === ledger.provider, 'DENIED');
  if (previous) {
    check(same(previous, receiptFor(value, previous.at, ledger.rules)), 'CONFLICT');
    return previous;
  }
  allowed(state, value, 'CONFLICT');
  const size = db.prepare('PRAGMA page_size').get().page_size;
  db.exec('PRAGMA max_page_count=' + Math.floor(maxBytes / size));
  if (value.op === 'fund') {
    const pages = db.prepare('PRAGMA page_count').get().page_count;
    budget(path, pages * size, ledger.holds, hasAdvances(ledger));
  }
  const result = receiptFor(value, Date.now(), ledger.rules);
  const row = entry(result, ledger);
  // Only fixed internal column names from entry() enter the SQL text.
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO entries(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
    .run(...Object.values(row));
  if (value.op !== 'deposit') {
    db.prepare('UPDATE ledger SET holds=holds+? WHERE singleton=1').run(value.op === 'fund' ? 1 : -1);
  }
  return result;
}

function transact(request) {
  check(request && typeof request === 'object', 'INVALID');
  const { dir, provider, mode, arbitrator, rules, binding, lookup, settle: input } = request;
  check(arbitrator === undefined || isAddress(arbitrator), 'INVALID');
  check(rules === undefined || (rules === 'trade-3.5' && isAddress(arbitrator)), 'INVALID');
  const version = rules ? 3 : arbitrator ? 2 : 1;
  const create = mode === 'create';
  check(id(provider) && (create || mode === 'existing'), 'INVALID');
  const opening = binding === undefined;
  const count = (opening ? 3 : 5) + (arbitrator ? 1 : 0) + (rules ? 1 : 0);
  check(Object.keys(request).length === count && typeof dir === 'string', 'INVALID');
  if (!opening) {
    check(!create && id(binding?.id) && typeof binding.files === 'string'
      && Object.keys(binding).length === 2 && ((lookup === undefined) !== (input === undefined)), 'INVALID');
  }
  const value = input === undefined ? null : instruction(input, arbitrator, rules);
  if (!opening && !value) check(id(lookup), 'INVALID');
  const { path, files, current } = privateFile(dir, create, binding, hasAdvances(request));
  // SQLite must never silently create a missing database on reconnect.
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=rw', { timeout: 150 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    db.exec(create || value ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (create) initialize(db, request, version);
    check(db.prepare('PRAGMA application_id').get().application_id === application);
    check(db.prepare('PRAGMA user_version').get().user_version === version);
    check(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
    const ledger = db.prepare('SELECT * FROM ledger WHERE singleton=1').get();
    check(ledger && id(ledger.id) && ledger.id !== provider);
    check(ledger.provider === provider && ledger.arbitrator === arbitrator && ledger.rules === rules, 'DENIED');
    let result;
    if (opening) {
      check(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
      db.prepare('SELECT reference,space,stage,receipt FROM entries LIMIT 0').all();
      result = { id: ledger.id, files };
    } else {
      check(ledger.id === binding.id);
      const reference = value?.reference ?? lookup;
      const row = db.prepare('SELECT space,stage FROM entries WHERE reference=?').get(reference);
      const space = row?.space ?? value?.space;
      const state = space ? history(db, ledger, space) : {};
      const previous = row ? state[row.stage] : null;
      if (row) check(previous?.reference === reference);
      result = value ? settle(db, path, ledger, value, state, previous) : previous;
    }
    current();
    db.exec('COMMIT');
    current();
    return result;
  } finally {
    db.close();
  }
}

function request() {
  const bytes = Buffer.alloc(8193);
  let length = 0;
  while (length < bytes.length) {
    const n = readSync(0, bytes, length, bytes.length - length, null);
    if (n === 0) break;
    length += n;
  }
  check(length < bytes.length, 'LIMIT');
  return parseJSON(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const result = transact(request());
    process.stdout.write(JSON.stringify({ result }));
  } catch (error) {
    const allowed = ['INVALID', 'DENIED', 'CONFLICT', 'LIMIT'];
    const code = allowed.includes(error.code) ? error.code : error.errcode === 13 ? 'LIMIT' : 'UNAVAILABLE';
    process.stdout.write(JSON.stringify({ error: code }));
  }
}
