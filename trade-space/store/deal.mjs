// Commands and the deal snapshot share a transaction. Only dispatch() talks to the ledger at runtime.
import { isDeepStrictEqual as same } from 'node:util';
import { openEscrow } from '../escrow/index.mjs';
import { agreementBytes, quote } from '../protocol/client.mjs';
import { check, Failure, id, revision, sha256 } from './database.mjs';
import { reserveUpload } from './current.mjs';
import { checkCase } from './decision.mjs';
import { active, caseAction, caseFields, changeCase, humanAction, receiptFields } from './dispute.mjs';

const commands = new Set(['offer', 'approve', 'fund', 'deliver', 'accept', 'release',
  'pause', 'resume', 'cancel', 'withdraw', 'refund', 'reconcile']);
export const isCommand = op => commands.has(op) || caseAction(op);
const expect = condition => check(condition, 'CONFLICT');
const allow = condition => check(condition, 'DENIED');

export function openLedger(db, dir, mode) {
  let escrow;
  try {
    const bound = db.sql('SELECT ledger FROM binding WHERE singleton=1').get()?.ledger;
    if (mode === 'existing') check(typeof bound === 'string' && /^[0-9a-f]{32}$/.test(bound));
    escrow = openEscrow({
      dir, mode, provider: db.provider,
      ...(db.arbitrator ? { arbitrator: db.arbitrator } : {}),
      ...(db.single ? { rules: db.rules } : {}),
    });
    check(typeof escrow.id === 'string' && /^[0-9a-f]{32}$/.test(escrow.id) && escrow.id !== db.provider);
    if (mode === 'create') {
      db.transaction(() => db.sql('INSERT INTO binding VALUES(1,?)').run(escrow.id));
    } else {
      check(bound === escrow.id);
    }
    return escrow;
  } catch (error) {
    try { escrow?.close(); } catch {}
    if (error instanceof Failure) throw error;
    throw new Failure('UNAVAILABLE');
  }
}

function parties(row, peer) {
  return row.role === 'buyer' ? { buyer: row.creator, seller: peer } : { buyer: peer, seller: row.creator };
}

export function beginDeal(db, row, peer) {
  const deal = {
    space: row.space, ...parties(row, peer), ledger: db.ledger, phase: 'negotiation',
    offer: null, approved: [], delivery: null, accepted: null, paused: [], cancellation: null,
    pending: null, funding: null, settlement: null,
    ...(db.arbitrator ? { dispute: null } : {}),
  };
  db.sql('INSERT INTO deals(space,snapshot) VALUES(?,?)').run(row.space, JSON.stringify(deal));
}

export function currentDeal(db, row) {
  allow(row.peer !== null);
  const saved = db.sql('SELECT snapshot,reference FROM deals WHERE space=?').get(row.space);
  check(saved);
  const deal = JSON.parse(saved.snapshot);
  const { buyer, seller } = parties(row, row.peer);
  check(deal.space === row.space && deal.ledger === db.ledger && deal.buyer === buyer && deal.seller === seller);
  check(Object.hasOwn(deal, 'dispute') === Boolean(db.arbitrator));
  check(saved.reference === (deal.pending?.reference ?? null));
  if (deal.offer) {
    const { seq, action, agreement, quote: costs } = deal.offer;
    const priced = terms(db, deal, seq, action);
    check(action.space === row.space && agreement === priced.agreement && same(costs, priced.quote));
  }
  // A damaged phase marker alone must never authorize delivery or close a funded space.
  if (deal.phase === 'negotiation') {
    check(!deal.funding && !deal.settlement && (!deal.pending || deal.pending.op === 'fund'));
  } else {
    check(deal.approved.includes(buyer) && deal.approved.includes(seller));
    verifyReceipt(instruction(db.provider, deal, { op: 'fund', reference: deal.funding?.reference }), deal.funding);
    if (db.single && deal.dispute) {
      checkCase(db, deal);
    } else if (deal.dispute) {
      const { deposits, proposal, ruling } = deal.dispute;
      check(!proposal || proposal.actor === db.arbitrator);
      check(!ruling || ruling.actor === db.arbitrator);
      check(deposits.length <= 2 && new Set(deposits.map(item => item.payer)).size === deposits.length);
      for (const deposit of deposits) {
        check(deposit.payer === buyer || deposit.payer === seller);
        verifyReceipt(instruction(db.provider, deal, {
          op: 'deposit', reference: deposit.reference, payer: deposit.payer,
        }), deposit);
      }
    }
    if (deal.phase === 'funded') {
      const pending = deal.pending?.op;
      check(!deal.settlement && (!pending || pending === 'release' || pending === 'refund'
        || (active(deal.dispute) && ((!db.single && pending === 'deposit') || pending === 'execute'))));
    } else {
      check(!deal.pending && (['released', 'refunded'].includes(deal.phase)
        || (active(deal.dispute) && deal.phase === 'resolved')));
      const op = { released: 'release', refunded: 'refund', resolved: 'execute' }[deal.phase];
      verifyReceipt(instruction(db.provider, deal, { op, reference: deal.settlement?.reference }), deal.settlement);
    }
  }
  return deal;
}

function files(sql, space, references, phase) {
  for (const ref of references) {
    const { meta } = revision(sql, space, ref.file, ref.version);
    expect(meta.phase === phase && meta.digest === ref.digest);
  }
}

function terms(db, deal, seq, action) {
  const { buyer, seller, ledger } = deal;
  const bytes = agreementBytes({ provider: db.provider, ledger, buyer, seller, seq, action,
    ...(db.arbitrator ? { arbitrator: db.arbitrator } : {}),
    ...(db.single ? { rules: db.rules } : {}) });
  return { agreement: sha256(bytes), quote: quote(action) };
}

function instruction(provider, deal, pending = deal.pending) {
  const { op, reference } = pending;
  const { space, ledger, buyer, seller, offer, accepted } = deal;
  const { amount, currency, plan, escrowBps, platformBps, payment, payout } = offer.action;
  return {
    provider, ledger, space, agreement: offer.agreement, reference, op, buyer, seller,
    amount, currency, plan, escrowBps, platformBps, payment, payout,
    delivery: op === 'release' ? accepted : null,
    ...caseFields(deal, pending),
  };
}

function verifyReceipt(sent, receipt) {
  check(Number.isSafeInteger(receipt?.at) && receipt.at > 0);
  check(typeof sent.reference === 'string' && /^[0-9a-f]{32}$/.test(sent.reference));
  check(same(receipt, { ...sent, quote: quote(sent), at: receipt.at, ...receiptFields(sent) }));
}

function authorize(deal, action, seq) {
  const { offer, seller, buyer } = deal;
  const expected = action.op === 'release' ? offer.quote.sellerNet : offer.quote.buyerTotal;
  expect(action.amount === expected && action.currency === offer.action.currency
    && action.payee === (action.op === 'refund' ? buyer : seller));
  deal.pending = { reference: id(), op: action.op, seq };
}

function negotiation(db, deal, actor, action, seq, data) {
  const { op, space } = action;
  const { offer, approved } = deal;
  if (op === 'offer') {
    expect(action.base === (offer?.seq ?? 0));
    files(db.sql, space, action.files, 'negotiation');
    const priced = terms(db, deal, seq, action);
    deal.offer = { seq, actor, action, ...priced };
    deal.approved = [];
    Object.assign(data, priced);
    return;
  }
  if (op === 'approve') {
    expect(!approved.includes(actor));
    approved.push(actor);
    return;
  }
  expect(op === 'fund');
  allow(actor === deal.buyer);
  expect(approved.includes(deal.buyer) && approved.includes(deal.seller));
  authorize(deal, action, seq);
}

function covered(db, deal, actor, action, seq, now) {
  const { buyer, seller, paused, delivery, cancellation } = deal;
  const { op } = action;
  if (caseAction(op)) return changeCase(db, deal, actor, action, seq, now);
  if (active(deal.dispute)) expect(['cancel', 'withdraw', 'refund'].includes(op));
  if (op === 'pause') {
    expect(!paused.includes(actor));
    paused.push(actor);
  } else if (op === 'resume') {
    allow(paused.includes(actor));
    deal.paused = paused.filter(owner => owner !== actor);
  } else if (op === 'cancel') {
    expect(!cancellation);
    deal.cancellation = { seq, actor };
  } else if (op === 'withdraw' || op === 'refund') {
    expect(cancellation && cancellation.seq === action.request);
    if (op === 'withdraw') {
      allow(actor === cancellation.actor);
      deal.cancellation = null;
    } else {
      allow(actor !== cancellation.actor);
      authorize(deal, action, seq);
    }
  } else {
    expect(!paused.length && !cancellation);
    if (op === 'deliver') {
      allow(actor === seller);
      expect(!deal.accepted && action.base === (delivery?.seq ?? 0));
      files(db.sql, deal.space, action.files, 'funded');
      deal.delivery = { seq, actor, note: action.note, files: action.files };
    } else {
      expect(op === 'accept' || op === 'release');
      allow(actor === buyer);
      expect(delivery && delivery.seq === action.delivery);
      files(db.sql, deal.space, delivery.files, 'funded');
      if (op === 'accept') {
        expect(!deal.accepted);
        deal.accepted = delivery.seq;
      } else {
        expect(deal.accepted === delivery.seq);
        authorize(deal, action, seq);
      }
    }
  }
}

function pendingInstruction(db, deal) {
  const original = db.sql('SELECT instruction FROM deals WHERE reference=? AND space=?')
    .get(deal.pending.reference, deal.space);
  const saved = original && JSON.parse(original.instruction);
  check(saved && same(saved, instruction(db.provider, deal)));
  return saved;
}

// Repeated control requests use separate allowances for each owner and operation.
// A full history cannot take away a counterparty's ability to finish or recover.
function checkBudget(sql, row, actor, op, now) {
  if (op === 'reconcile') {
    const earlier = sql(`SELECT at FROM events WHERE space=? AND actor=? AND op=?
      ORDER BY seq DESC LIMIT 1 OFFSET 31`).get(row.space, actor, op);
    check(!earlier || earlier.at <= now - 60_000, 'LIMIT');
  } else if (row.seq >= 4096 && ['pause', 'cancel', 'deliver'].includes(op)) {
    const count = sql('SELECT count(*) AS n FROM events WHERE space=? AND actor=? AND op=? AND seq>4096')
      .get(row.space, actor, op).n;
    check(count < 32, 'LIMIT');
  }
}

export function command(db, row, packet, now) {
  const { actor, action } = packet;
  const { op, space, ...data } = action;
  allow(actor === packet.as && (humanAction(op) ? actor === db.arbitrator : actor === row.creator || actor === row.peer));
  expect(row.state === 'open');
  const deal = currentDeal(db, row);
  const seq = row.seq + 1;
  if (op === 'reconcile') {
    expect(deal.pending?.reference === action.target);
    checkBudget(db.sql, row, actor, op, now);
    return { data, send: pendingInstruction(db, deal) };
  }
  expect(!deal.pending);
  checkBudget(db.sql, row, actor, op, now);
  if (op !== 'offer') {
    const { offer } = deal;
    expect(offer && action.agreement === offer.agreement);
    if (op === 'approve' || op === 'fund') files(db.sql, space, offer.action.files, 'negotiation');
  }
  if (deal.phase === 'negotiation') {
    negotiation(db, deal, actor, action, seq, data);
    if (db.single && op === 'fund') reserveUpload(db, row);
  } else {
    expect(deal.phase === 'funded');
    covered(db, deal, actor, action, seq, now);
    if (db.single && op === 'challenge') data.answerDue = deal.dispute.answerDue;
  }
  const send = deal.pending ? instruction(db.provider, deal) : null;
  db.sql('UPDATE deals SET snapshot=?,reference=?,instruction=? WHERE space=?')
    .run(JSON.stringify(deal), send?.reference ?? null, send && JSON.stringify(send), space);
  return { data, send };
}

function confirm(db, sent, receipt) {
  const { sql } = db;
  const { space, op } = sent;
  const row = sql('SELECT * FROM spaces WHERE space=?').get(space);
  check(row?.state === 'open');
  const deal = currentDeal(db, row);
  check(deal.pending && same(pendingInstruction(db, deal), sent));
  const original = sql('SELECT actor,op FROM events WHERE space=? AND seq=?').get(space, deal.pending.seq);
  check(original?.op === op);
  deal.pending = null;
  if (op === 'fund') {
    deal.phase = 'funded';
    deal.funding = receipt;
  } else if (op === 'deposit') {
    check(original.actor === sent.payer && active(deal.dispute));
    deal.dispute.deposits.push(receipt);
  } else {
    deal.phase = { release: 'released', refund: 'refunded', execute: 'resolved' }[op];
    if (db.single) sql('DELETE FROM reservations WHERE space=?').run(space);
    deal.settlement = receipt;
    deal.paused = [];
    deal.cancellation = null;
  }
  sql('UPDATE deals SET snapshot=?,reference=NULL,instruction=NULL WHERE space=?')
    .run(JSON.stringify(deal), space);
  sql('UPDATE spaces SET seq=seq+1 WHERE space=?').run(space);
  // Attribute the confirmation to the original authorizer, even if the other owner recovered it.
  sql(`INSERT INTO events(space,seq,at,actor,principal,op,data) VALUES(?,?,?,?,?,'settled',?)`)
    .run(space, row.seq + 1, Date.now(), original.actor, original.actor, JSON.stringify(receipt));
}

export function dispatch(db, escrow, sent, recover) {
  // Authorization is already durable. Any uncertainty leaves it pending under the same reference.
  try {
    const existing = recover ? escrow.lookup(sent.reference) : null;
    const receipt = existing === null ? escrow.settle({ ...sent }) : existing;
    verifyReceipt(sent, receipt);
    db.transaction(() => confirm(db, sent, receipt));
  } catch {
    // The caller receives the original command receipt and must check the deal for coverage.
  }
}
