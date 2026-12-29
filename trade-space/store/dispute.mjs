// The store alone checks access to earlier events. Only numerical terms and IDs reach escrow.
import { decide } from './decision.mjs';
import { allocation, allocation35, answerWindowMs, tariff } from '../protocol/client.mjs';
import { check, id, revision } from './database.mjs';

const commands = new Set(['challenge', 'retract', 'answer', 'mediate', 'respond', 'deposit', 'rule', 'decide', 'execute']);
export const caseAction = op => commands.has(op);
export const humanAction = op => op === 'mediate' || op === 'rule' || op === 'decide';
export const active = dispute => Boolean(dispute && !dispute.retracted);
const expect = condition => check(condition, 'CONFLICT');
const allow = condition => check(condition, 'DENIED');
const fee = tariff.legacyAdvance;

function evidence(sql, space, seq, action) {
  const refs = action.evidence;
  if (humanAction(action.op)) check(refs?.length, 'INVALID');
  if (!refs) return;
  check(refs.length <= 12 && new Set(refs).size === refs.length, 'INVALID');
  for (const number of refs) {
    expect(number > 0 && number < seq);
    const event = sql('SELECT op,data FROM events WHERE space=? AND seq=?').get(space, number);
    expect(event && event.op !== 'request');
    if (event.op === 'put') {
      const { file, version } = JSON.parse(event.data);
      const stored = revision(sql, space, file, version);
      check(stored.seq === number);
    }
  }
}

function challenge({ sql, single }, deal, actor, action, seq, now) {
  const { space, dispute } = deal;
  expect(!active(dispute) && action.base === (dispute?.seq ?? 0));
  expect(action.delivery === (deal.delivery?.seq ?? 0));
  const count = sql("SELECT count(*) AS n FROM events WHERE space=? AND actor=? AND op='challenge'")
    .get(space, actor).n;
  check(count < 32, 'LIMIT');
  deal.dispute = {
    seq, actor, delivery: action.delivery, reason: action.reason, evidence: action.evidence,
    retracted: false,
    ...(single ? { answerDue: now + answerWindowMs, answer: null, ruling: null }
      : { answer: null, proposal: null, responses: [], deposits: [], ruling: null }),
  };
  // Referral is permanent for inspection, including after retraction or closure.
  sql('INSERT OR IGNORE INTO referrals(space) VALUES(?)').run(space);
}

function advances(deal) {
  const receipts = deal.dispute?.deposits ?? [];
  return {
    buyerDeposit: receipts.some(item => item.payer === deal.buyer) ? fee : 0,
    sellerDeposit: receipts.some(item => item.payer === deal.seller) ? fee : 0,
  };
}

function contested(dispute) {
  return dispute.responses.length === 2 && dispute.responses.some(item => !item.agree);
}

function decision(dispute) {
  expect(dispute.responses.length === 2);
  const result = contested(dispute) ? dispute.ruling : dispute.proposal;
  expect(result);
  return result;
}

function authorizeExecution(deal, actor, action, seq, single) {
  const { buyer, seller, dispute, offer, cancellation } = deal;
  if (cancellation) {
    expect(action.decline === cancellation.seq);
    allow(actor !== cancellation.actor);
  } else {
    expect(!Object.hasOwn(action, 'decline'));
  }
  const final = single ? dispute.ruling : decision(dispute);
  expect(final && action.decision === final.seq && action.sellerBps === final.sellerBps);
  expect(action.buyer === buyer && action.seller === seller && action.currency === offer.action.currency);
  const { buyerDeposit, sellerDeposit } = advances(deal);
  const amounts = single ? allocation35(offer.action, final.sellerBps)
    : allocation(offer.action, final.sellerBps, buyerDeposit, sellerDeposit, Boolean(dispute.ruling));
  expect(action.buyerReturn === amounts.buyerReturn && action.sellerReturn === amounts.sellerReturn);
  // The decline belongs to the signed command only. It commits together with the pending execution.
  deal.cancellation = null;
  deal.pending = { reference: id(), op: 'execute', seq };
}

export function changeCase(db, deal, actor, action, seq, now) {
  const { dispute } = deal;
  const { op, reason, sellerBps } = action;
  allow(humanAction(op) ? actor === db.arbitrator : actor === deal.buyer || actor === deal.seller);
  evidence(db.sql, deal.space, seq, action);
  if (op === 'challenge') return challenge(db, deal, actor, action, seq, now);
  expect(active(dispute) && action.case === dispute.seq);
  const statement = { seq, actor, reason, evidence: action.evidence };
  if (op === 'retract') {
    allow(actor === dispute.actor);
    expect(!dispute.proposal && !dispute.ruling);
    dispute.retracted = true;
  } else if (op === 'answer') {
    allow(actor !== dispute.actor);
    expect(!dispute.answer && !dispute.proposal && !dispute.ruling);
    dispute.answer = statement;
  } else if (op === 'decide') {
    decide(db, deal, action, statement, now);
  } else if (op === 'mediate') {
    expect(dispute.answer && !dispute.proposal);
    dispute.proposal = { ...statement, sellerBps };
  } else if (op === 'execute') {
    authorizeExecution(deal, actor, action, seq, db.single);
  } else {
    expect(dispute.proposal && action.proposal === dispute.proposal.seq && !dispute.ruling);
    if (op === 'respond') {
      expect(!dispute.responses.some(item => item.actor === actor));
      dispute.responses.push({ seq, actor, agree: action.agree, reason });
    } else {
      expect(contested(dispute));
      if (op === 'deposit') {
        allow(action.payer === actor);
        expect(action.amount === fee && action.currency === deal.offer.action.currency);
        expect(!dispute.deposits.some(item => item.payer === actor));
        deal.pending = { reference: id(), op, seq, payer: actor };
      } else {
        const { buyerDeposit, sellerDeposit } = advances(deal);
        expect(op === 'rule' && buyerDeposit === fee && sellerDeposit === fee);
        dispute.ruling = { ...statement, sellerBps };
      }
    }
  }
}

// Build the same fields from current state during authorization, recovery and receipt validation.
export function caseFields(deal, { op, payer }) {
  const { dispute } = deal;
  if (op === 'refund' && !dispute?.deposits?.length) return {};
  if (op === 'execute' && dispute?.answerDue !== undefined) {
    check(active(dispute) && dispute.ruling);
    return { case: dispute.seq, delivery: dispute.delivery, decision: dispute.ruling.seq,
      sellerBps: dispute.ruling.sellerBps };
  }
  if (!['deposit', 'execute', 'refund'].includes(op)) return {};
  check(active(dispute) && dispute.proposal);
  const fields = { case: dispute.seq, proposal: dispute.proposal.seq };
  if (op === 'deposit') return { ...fields, delivery: dispute.delivery, payer, fee };
  if (op === 'refund') return { ...fields, ...advances(deal) };
  const final = decision(dispute);
  return { ...fields, delivery: dispute.delivery, decision: final.seq, sellerBps: final.sellerBps, ...advances(deal) };
}

export function receiptFields(sent) {
  if (sent.op !== 'execute' && !(sent.op === 'refund' && Object.hasOwn(sent, 'buyerDeposit'))) return {};
  if (sent.op === 'execute' && !Object.hasOwn(sent, 'proposal')) return { allocation: allocation35(sent, sent.sellerBps) };
  const formal = sent.op === 'execute' && sent.decision > sent.proposal;
  return { allocation: allocation(sent, sent.sellerBps ?? 0, sent.buyerDeposit, sent.sellerDeposit, formal) };
}
