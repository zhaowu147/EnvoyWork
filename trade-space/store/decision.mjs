// A ruling is local to the referred space. Neither evidence nor reasons reach the ledger.
import { isDeepStrictEqual as same } from 'node:util';
import { answerWindowMs } from '../protocol/client.mjs';
import { check, revision } from './database.mjs';

const expect = condition => check(condition, 'CONFLICT');

function record(sql, space, seq, actor, op) {
  const row = sql('SELECT at,actor,principal,op,data FROM events WHERE space=? AND seq=?').get(space, seq);
  check(row && row.op === op && row.actor === actor && row.principal === actor);
  return { at: row.at, data: JSON.parse(row.data) };
}

// Check the stored deadline and authorities against their original events on recovery too.
export function checkCase(db, deal) {
  const { space, dispute, buyer, seller, offer } = deal;
  const { seq, actor, delivery, reason, evidence, answerDue, answer, ruling } = dispute;
  check(actor === buyer || actor === seller);
  const opening = record(db.sql, space, seq, actor, 'challenge');
  check(answerDue === opening.at + answerWindowMs);
  check(same(opening.data, { agreement: offer.agreement, base: opening.data.base, delivery, reason, evidence, answerDue }));
  if (!dispute.retracted) check(delivery === (deal.delivery?.seq ?? 0));
  const basis = { agreement: offer.agreement, case: seq };
  if (answer) {
    check(answer.actor === (actor === buyer ? seller : buyer) && answer.seq > seq);
    const entry = record(db.sql, space, answer.seq, answer.actor, 'answer');
    check(same(entry.data, { ...basis, reason: answer.reason, evidence: answer.evidence }));
  }
  if (ruling) {
    check(!dispute.retracted && ruling.actor === db.arbitrator && ruling.seq > (answer?.seq ?? seq));
    check(ruling.answer === (answer?.seq ?? 0));
    const entry = record(db.sql, space, ruling.seq, ruling.actor, 'decide');
    check(answer || entry.at >= answerDue);
    check(same(entry.data, { ...basis, answer: ruling.answer, sellerBps: ruling.sellerBps,
      reason: ruling.reason, evidence: ruling.evidence }));
  }
}

function checkVersions(sql, space, seq, refs, phase) {
  for (const { file, version, digest } of refs) {
    const stored = revision(sql, space, file, version);
    expect(stored.seq < seq && stored.meta.phase === phase && stored.meta.digest === digest);
  }
}

export function decide(db, deal, action, statement, now) {
  const { sql } = db;
  const { space, offer, delivery, dispute } = deal;
  expect(!dispute.ruling && action.answer === (dispute.answer?.seq ?? 0));
  expect(dispute.answer || now >= dispute.answerDue);
  expect(action.evidence.includes(offer.seq) && (!delivery || action.evidence.includes(delivery.seq)));

  const agreed = record(sql, space, offer.seq, offer.actor, 'offer');
  const { op, space: originalSpace, ...terms } = offer.action;
  check(op === 'offer' && originalSpace === space && (offer.actor === deal.buyer || offer.actor === deal.seller));
  check(same(agreed.data, { ...terms, agreement: offer.agreement, quote: offer.quote }));
  checkVersions(sql, space, offer.seq, terms.files, 'negotiation');
  if (delivery) {
    const sent = record(sql, space, delivery.seq, deal.seller, 'deliver');
    check(delivery.actor === deal.seller && same(sent.data, { base: sent.data.base, agreement: offer.agreement,
      note: delivery.note, files: delivery.files }));
    checkVersions(sql, space, delivery.seq, delivery.files, 'funded');
  }
  dispute.ruling = { ...statement, answer: action.answer, sellerBps: action.sellerBps };
}
