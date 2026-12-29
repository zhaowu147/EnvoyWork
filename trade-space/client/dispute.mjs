import { isDeepStrictEqual as same } from 'node:util';
import { allocation, allocation35, answerWindowMs, signingInput, tariff } from '../protocol/client.mjs';
import { check } from './files.mjs';
import { advances } from './receipts.mjs';

export const disputeWrites = new Set(['challenge', 'retract', 'answer', 'mediate', 'respond', 'deposit', 'rule', 'decide', 'execute']);
export const humanAction = op => op === 'mediate' || op === 'rule' || op === 'decide';
const positive = n => Number.isSafeInteger(n) && n > 0;
const share = n => Number.isInteger(n) && n >= 0 && n <= 10000;
const reason = value => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= 2048;
const valid = condition => check(condition, 'UNAVAILABLE');
const contested = c => c.responses.length === 2 && c.responses.some(r => !r.agree);
const decision = c => c.ruling ?? (c.responses.length === 2 && !contested(c) ? c.proposal : null);

export function statement(entry, previous, actor, type) {
  const { seq, evidence } = entry;
  valid(positive(seq) && seq > previous && entry.actor === actor && reason(entry.reason));
  const expected = { seq, actor, reason: entry.reason };
  if (type === 'response') {
    valid(typeof entry.agree === 'boolean');
    expected.agree = entry.agree;
  } else {
    valid(Array.isArray(evidence) && evidence.length <= 12 && new Set(evidence).size === evidence.length
      && evidence.every(ref => positive(ref) && ref < seq));
    expected.evidence = evidence;
    if (type === 'decision') {
      valid(evidence.length && share(entry.sellerBps));
      expected.sellerBps = entry.sellerBps;
    }
  }
  valid(same(entry, expected));
}

function verifyDecision(deal, arbitrator, c) {
  const { buyer, seller } = deal;
  const { proposal, responses, deposits, ruling } = c;
  if (proposal !== null) {
    valid(!c.retracted && c.answer);
    statement(proposal, c.answer.seq, arbitrator, 'decision');
  }
  valid(Array.isArray(responses) && responses.length <= 2 && Array.isArray(deposits) && deposits.length <= 2);
  const actors = new Set();
  let previous = proposal?.seq;
  for (const response of responses) {
    valid(!actors.has(response.actor) && [buyer, seller].includes(response.actor));
    statement(response, previous, response.actor, 'response');
    previous = response.seq;
    actors.add(response.actor);
  }
  if (deposits.length) valid(contested(c));
  for (const receipt of deposits) {
    valid(receipt.op === 'deposit' && receipt.case === c.seq
      && receipt.proposal === proposal.seq && receipt.delivery === c.delivery);
  }
  if (ruling !== null) {
    valid(deposits.length === 2);
    statement(ruling, previous, arbitrator, 'decision');
  }
}

export function verifyDispute(deal, arbitrator) {
  const { buyer, seller, pending, settlement, dispute: c, phase } = deal;
  if (!c) {
    valid(c === null && phase !== 'resolved' && !['execute', 'deposit'].includes(pending?.op));
    return;
  }
  const { delivery, retracted, answer, proposal, responses, deposits, ruling, ...opening } = c;
  valid(phase !== 'negotiation' && [buyer, seller].includes(c.actor) && typeof retracted === 'boolean');
  valid(delivery === 0 || (positive(delivery) && delivery > deal.offer.seq && delivery <= deal.delivery?.seq));
  valid(retracted || delivery === (deal.delivery?.seq ?? 0));
  statement(opening, Math.max(delivery, deal.offer.seq), c.actor, 'opening');
  if (answer !== null) statement(answer, c.seq, c.actor === buyer ? seller : buyer, 'answer');
  verifyDecision(deal, arbitrator, c);
  if (pending) {
    valid(pending.seq > c.seq && !deposits.some(d => d.reference === pending.reference));
    if (pending.op === 'release') valid(retracted);
    if (pending.op === 'deposit') {
      valid(contested(c) && pending.seq > responses.at(-1).seq && [buyer, seller].includes(pending.payer)
        && !deposits.some(d => d.payer === pending.payer));
    }
  }
  if (phase === 'released') valid(retracted);
  if (phase === 'resolved' || pending?.op === 'execute') {
    const chosen = decision(c);
    valid(chosen && !deal.cancellation);
    if (pending) valid(pending.seq > Math.max(chosen.seq, responses.at(-1).seq));
    else valid(settlement.case === c.seq && settlement.proposal === proposal.seq
      && settlement.decision === chosen.seq && settlement.sellerBps === chosen.sellerBps
      && settlement.delivery === delivery);
  }
}

// Check exact new event fields with the same action validator as the signer.
// References outside this page remain subject to the store's visibility check.
export function verifyCaseEvent(event, page, site, buyer, seller) {
  const { actor, op, seq, data, at } = event;
  const single = site.rules === 'trade-3.5';
  valid(single ? !['respond', 'mediate', 'rule', 'deposit'].includes(op) : site.rules === 'trade-3.3' && op !== 'decide');
  valid(actor === event.as && Object.keys(event).length === 6);
  valid(buyer && seller && buyer !== seller && ![buyer, seller].includes(site.arbitrator));
  valid(humanAction(op) ? actor === site.arbitrator : actor === buyer || actor === seller);
  valid(!Object.hasOwn(data, 'space') && !Object.hasOwn(data, 'op'));
  const action = { op, space: page.space, ...data };
  if (single && op === 'challenge') {
    valid(positive(data.answerDue) && data.answerDue === at + answerWindowMs);
    delete action.answerDue;
  }
  // Only action validation is needed. History contains no signature or request ID.
  signingInput({ v: 1, actor, as: actor, provider: site.provider, rid: page.space, at, action }, false);
  function earlier(reference, allowed) {
    if (!reference) return;
    valid(reference < seq);
    if (reference < page.events[0].seq) return;
    const item = page.events.find(row => row.seq === reference);
    if (!item && page.sparse) return;
    valid(item && item.op !== 'request' && (!allowed || allowed.includes(item.op)));
    if (item.data.agreement) valid(item.data.agreement === action.agreement || !allowed);
    return item;
  }
  if (data.proposal) valid(data.proposal > data.case);
  if (data.decision) valid(data.decision > data.case);
  for (const ref of data.evidence ?? []) earlier(ref);
  const opening = earlier(data.case ?? data.base, ['challenge']);
  const proposal = earlier(data.proposal, ['mediate']);
  if (proposal) valid(proposal.data.case === data.case);
  earlier(data.delivery, ['deliver']);
  if (opening && op === 'answer') valid(actor !== opening.actor);
  if (opening && op === 'retract') valid(actor === opening.actor);
  if (op === 'decide') {
    if (data.answer) valid(data.answer > data.case);
    const reply = earlier(data.answer, ['answer']);
    if (reply) valid(reply.data.case === data.case);
    if (opening) valid((data.answer || at >= opening.data.answerDue)
      && (!opening.data.delivery || data.evidence.includes(opening.data.delivery)));
    const offer = page.events.find(e => e.op === 'offer' && e.data.agreement === data.agreement);
    if (offer) valid(offer.seq < seq && data.evidence.includes(offer.seq));
    const answered = page.events.find(e => e.op === 'answer' && e.data.case === data.case);
    if (answered) valid(data.answer === answered.seq);
  }
  if (op === 'deposit') valid(data.payer === actor);
  if (op === 'execute') {
    const result = earlier(data.decision, single ? ['decide'] : ['mediate', 'rule']);
    valid(data.buyer === buyer && data.seller === seller);
    if (result) valid(result.data.case === data.case && result.data.sellerBps === data.sellerBps);
    const declined = earlier(data.decline, ['cancel']);
    if (declined) valid(declined.actor !== actor);
    const last = page.events.findLast(e => e.seq < seq && ['cancel', 'withdraw'].includes(e.op));
    if (last && !page.sparse) valid(data.decline === (last.op === 'cancel' ? last.seq : undefined));
  }
  const price = page.events.findLast(e => e.seq < seq && (e.op === 'offer' || e.op === 'settled'))?.data;
  if (price && (!page.sparse || price.agreement === data.agreement)) {
    valid(price.agreement === data.agreement);
    if (data.currency) valid(data.currency === price.currency);
    if (op === 'execute') {
      const chosen = page.events.find(e => e.seq === data.decision);
      if (chosen || single) {
        const formal = chosen?.op === 'rule';
        const amount = formal ? tariff.legacyAdvance : 0;
        const returns = single ? allocation35(price, data.sellerBps) : allocation(price, data.sellerBps, amount, amount, formal);
        valid(data.buyerReturn === returns.buyerReturn && data.sellerReturn === returns.sellerReturn);
      }
    }
  }
}

export function checkCaseCommand(deal, action, actor, single = false) {
  const { buyer, seller, dispute: c, offer } = deal;
  const { op } = action;
  check(offer?.agreement === action.agreement, 'CONFLICT');
  if (op === 'challenge') return;
  // An earlier answer or retraction may already have a receipt. An obsolete
  // case cannot accept a new command; the store checks exact replay.
  if (c?.seq > action.case && (op === 'answer' || op === 'retract')) return;
  check(c && c.seq === action.case, 'CONFLICT');
  if (action.proposal) check(action.proposal === c.proposal?.seq, 'CONFLICT');
  if (op === 'deposit') {
    check(action.payer === actor, 'DENIED');
    check(action.currency === offer.action.currency && contested(c), 'CONFLICT');
  }
  if (op === 'execute') {
    if (deal.cancellation) {
      check(action.decline === deal.cancellation.seq, 'CONFLICT');
      check(actor !== deal.cancellation.actor, 'DENIED');
    } else if (Object.hasOwn(action, 'decline')) {
      // Recording execution clears the request. Only the store can recognize
      // an exact replay of that command once it is pending or settled.
      check(deal.pending?.op === 'execute' || deal.settlement?.op === 'execute', 'CONFLICT');
    }
    const choice = single ? c.ruling : decision(c);
    check(choice && choice.seq === action.decision && action.sellerBps === choice.sellerBps
      && action.currency === offer.action.currency && action.buyer === buyer && action.seller === seller, 'CONFLICT');
    const { buyerDeposit, sellerDeposit } = advances(c.deposits ?? [], buyer, seller);
    const returns = single ? allocation35(offer.action, choice.sellerBps)
      : allocation(offer.action, choice.sellerBps, buyerDeposit, sellerDeposit, Boolean(c.ruling));
    check(returns.buyerReturn === action.buyerReturn && returns.sellerReturn === action.sellerReturn, 'CONFLICT');
  }
}

export function checkCaseResult(deal, action, actor, seq) {
  const c = deal.dispute;
  valid(c && deal.offer?.agreement === action.agreement);
  if (action.op === 'challenge') {
    valid(c.seq >= seq);
    if (c.seq === seq) valid(c.actor === actor && c.delivery === action.delivery && c.reason === action.reason
      && same(c.evidence, action.evidence));
    return;
  }
  if (c.seq > seq && (action.op === 'answer' || action.op === 'retract')) return;
  valid(c.seq === action.case && seq > c.seq);
  if (action.op === 'retract') return valid(c.retracted && c.actor === actor);
  if (action.op === 'deposit') {
    return valid(c.deposits.some(r => r.payer === actor)
      || deal.pending?.op === 'deposit' && deal.pending.seq === seq && deal.pending.payer === actor);
  }
  if (action.op === 'execute') {
    return valid(deal.settlement?.op === 'execute' || deal.pending?.op === 'execute' && deal.pending.seq === seq);
  }
  const row = action.op === 'respond' ? c.responses.find(r => r.actor === actor)
    : { answer: c.answer, mediate: c.proposal, rule: c.ruling, decide: c.ruling }[action.op];
  valid(row?.seq === seq && row.actor === actor && row.reason === action.reason
    && row.answer === action.answer && row.agree === action.agree && row.sellerBps === action.sellerBps && same(row.evidence, action.evidence));
}

// Explain the next decision without constructing or sending an authorization.
export function guidance(deal, site, actor, principal) {
  const { dispute: c, offer, pending, phase, cancellation, buyer, seller } = deal;
  const role = actor !== principal ? 'delegate' : actor === site.reviewer ? 'reviewer'
    : actor === site.arbitrator ? 'arbitrator' : actor === buyer ? 'buyer' : 'seller';
  const owner = role === 'buyer' || role === 'seller';
  const human = role === 'arbitrator';
  const info = {
    role, simulation: true, arbitrator: site.arbitrator, advanceEach: tariff.legacyAdvance, combinedFormalCost: tariff.legacyAdvance,
    currency: offer?.action.currency ?? null, next: [],
  };
  const status = (message, next = []) => ({ ...info, message, next });
  if (pending) return status('Waiting for the original ledger confirmation.', owner ? ['reconcile'] : []);
  if (phase === 'negotiation') return status('No confirmed coverage. Check the terms and both approvals.');
  if (phase !== 'funded') return status('Final simulation receipt recorded.');
  if (!c || c.retracted) return status('No active challenge.', owner ? ['challenge'] : []);
  const opener = actor === c.actor;
  if (!c.answer) {
    return status('Waiting for the other owner to answer.', owner ? [opener ? 'retract' : 'answer'] : []);
  }
  if (!c.proposal) {
    return status('Waiting for a human proposal.', human ? ['mediate'] : owner && opener ? ['retract'] : []);
  }
  const choice = decision(c);
  const { buyerDeposit, sellerDeposit } = advances(c.deposits, buyer, seller);
  info.buyerDeposit = buyerDeposit;
  info.sellerDeposit = sellerDeposit;
  const rejected = c.responses.some(response => !response.agree);
  if (!rejected) info.proposed = allocation(offer.action, c.proposal.sellerBps, 0, 0, false);
  else {
    info.proposalStatus = 'historical';
    const owners = [buyer, seller];
    const roleOf = address => address === buyer ? 'buyer' : 'seller';
    info.awaitingResponse = owners.filter(a => !c.responses.some(r => r.actor === a)).map(roleOf);
    if (!info.awaitingResponse.length) {
      info.awaitingAdvance = owners.filter(a => !c.deposits.some(d => d.payer === a)).map(roleOf);
    }
  }
  if (c.responses.length < 2) {
    const needed = owner && !c.responses.some(r => r.actor === actor);
    if (rejected) return status('An objection rules out mutual execution. The remaining response is still required.',
      needed ? ['respond'] : []);
    return status(needed ? 'Review the proposal and give your response.' : 'Waiting for an owner response.',
      needed ? ['respond'] : []);
  }
  if (choice) {
    info.decision = choice.seq;
    info.allocation = allocation(offer.action, choice.sellerBps, buyerDeposit, sellerDeposit, Boolean(c.ruling));
    if (cancellation) {
      info.refund = allocation(offer.action, 0, buyerDeposit, sellerDeposit, false);
      info.request = cancellation.seq;
      if (actor === cancellation.actor) return status('Withdraw your refund request before execution.', ['withdraw']);
      if (owner) return status('Confirm the refund or explicitly decline this request when executing the decision.',
        ['refund', 'execute']);
      return status('An owner must resolve the refund request.');
    }
    return status('The decision needs a separate execution request.', owner ? ['execute'] : []);
  }
  if (c.deposits.length < 2) {
    const needed = owner && !c.deposits.some(r => r.payer === actor);
    return status('Waiting for both voluntary advances. Funds remain held.', needed ? ['deposit'] : []);
  }
  return status('Waiting for a human ruling.', human ? ['rule'] : []);
}
