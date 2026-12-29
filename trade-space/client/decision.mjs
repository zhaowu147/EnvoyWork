// Local checks and guidance for a single human decision. Nothing here grants authority.
import { isDeepStrictEqual as same } from 'node:util';
import { allocation35, answerWindowMs, isAddress, quote } from '../protocol/client.mjs';
import { check } from './files.mjs';
import { statement } from './dispute.mjs';

const valid = condition => check(condition, 'UNAVAILABLE');
const positive = n => Number.isSafeInteger(n) && n > 0;
const bounded = (n, limit) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
const MiB = 1024 ** 2;
export const single = site => site.rules === 'trade-3.5';

export function compare(input) {
  const { amount, currency, escrowBps, platformBps, payment, payout, plan } = input ?? {};
  check(positive(amount) && amount <= 1_000_000_000);
  check(plan === undefined || ['standard', 'flat'].includes(plan));
  const terms = { amount, currency, escrowBps, platformBps, payment, payout };
  // Validate all common fields first. Only the positive-net test can then fail per plan.
  quote({ ...terms, amount: 100000, plan: 'standard' });
  function option(plan) {
    let costs;
    try { costs = quote({ ...terms, plan }); }
    catch (error) {
      if (error.code !== 'INVALID') throw error;
      return { available: false, reason: 'No positive seller net.' };
    }
    const combinedFee = costs.buyerTotal - costs.sellerNet;
    const hundredths = Math.floor((combinedFee * 10000 + Math.floor(amount / 2)) / amount);
    const effectivePercent = (hundredths / 100).toFixed(2) + '%';
    return { available: true, ...costs, combinedFee, effectivePercent };
  }
  return { ...terms, standard: option('standard'), flat: option('flat') };
}

export function validSummary(row) {
  return typeof row?.space === 'string' && /^[0-9a-f]{32}$/.test(row.space)
    && typeof row.title === 'string' && row.title.length > 0
    && isAddress(row.creator) && ['buyer', 'seller'].includes(row.role) && positive(row.expires)
    && ['waiting', 'open', 'closed'].includes(row.state)
    && (row.peer === null ? row.state !== 'open' : isAddress(row.peer) && row.state !== 'waiting');
}

export function verifyActivity({ state, peer, activity }) {
  const { at, phase, step, who } = activity ?? {};
  valid(positive(at) && same(activity, { at, phase, step, who }));
  valid(peer ? ['negotiation', 'funded', 'released', 'refunded', 'resolved'].includes(phase) : phase === null);
  valid(['buyer', 'seller', 'both', 'arbitrator', null].includes(who));
  if (state === 'closed') return valid(step === 'closed' && who === null);
  if (!peer) return valid(step === 'invitation' && who === null);
  if (phase === 'negotiation') {
    valid(['negotiation', 'approval', 'funding', 'pending'].includes(step));
  } else if (phase === 'funded') {
    valid(['delivery', 'acceptance', 'release', 'paused', 'refund', 'pending', 'answer', 'decision', 'execution'].includes(step));
  } else return valid(step === 'finished' && who === null);
  const actors = {
    negotiation: ['both'], approval: ['buyer', 'seller', 'both'], funding: ['buyer'], pending: ['both'],
    delivery: ['seller'], acceptance: ['buyer'], release: ['buyer'], paused: ['buyer', 'seller', 'both'],
    refund: ['buyer', 'seller'], answer: ['buyer', 'seller'], decision: ['arbitrator'], execution: ['both'],
  };
  valid(actors[step].includes(who));
}

export function verifyRecent({ space, before }, page) {
  const { events, next, now, capacity } = page;
  valid(Object.keys(page).length === 11 && page.space === space && validSummary(page) && page.peer);
  valid(Array.isArray(events) && events.length <= 20 && positive(now));
  valid(next === null || (events.length && next === events[0].seq));
  valid(!before || !events.length || events.at(-1).seq < before);
  valid(before || events.length);
  const { eventsLeft, spaceBytesLeft, providerBytesLeft, reserved, canFund } = capacity ?? {};
  valid(same(capacity, { eventsLeft, spaceBytesLeft, providerBytesLeft, reserved, canFund }));
  valid(bounded(eventsLeft, 4096) && bounded(spaceBytesLeft, 64 * MiB) && bounded(providerBytesLeft, 4096 * MiB));
  valid(typeof reserved === 'boolean' && typeof canFund === 'boolean');
  if (canFund) valid(!reserved && eventsLeft >= 3 && spaceBytesLeft >= MiB && providerBytesLeft >= MiB);
}

function matches(event, ref) {
  return event.op === 'put' && event.data.file === ref.file && event.data.version === ref.version
    && event.data.digest === ref.digest;
}

export function verifyReferences({ seqs, files }, result) {
  const { events } = result;
  valid(Object.keys(result).length === 1 && Array.isArray(events) && events.length <= seqs.length + files.length);
  const expected = new Set(seqs);
  for (const ref of files) {
    const found = events.filter(event => matches(event, ref));
    valid(found.length === 1);
    expected.add(found[0].seq);
  }
  valid(same(events.map(e => e.seq), [...expected].sort((a, b) => a - b)));
}

export function verifySingle(deal, arbitrator) {
  const { buyer, seller, pending, settlement, dispute: c, phase, delivery, offer } = deal;
  valid(pending?.op !== 'deposit');
  if (c === null) return valid(phase !== 'resolved' && pending?.op !== 'execute');
  const { delivery: challenged, retracted, answerDue, answer, ruling, ...opening } = c;
  valid(phase !== 'negotiation' && [buyer, seller].includes(c.actor) && typeof retracted === 'boolean');
  valid(positive(answerDue) && answerDue > answerWindowMs);
  valid(challenged === 0 || (positive(challenged) && challenged > offer.seq && challenged <= delivery?.seq));
  valid(retracted || (challenged === (delivery?.seq ?? 0) && phase !== 'released' && pending?.op !== 'release'));
  statement(opening, Math.max(challenged, offer.seq), c.actor, 'opening');
  if (answer !== null) statement(answer, c.seq, c.actor === buyer ? seller : buyer, 'answer');
  if (ruling !== null) {
    const { answer: pinned, ...decision } = ruling;
    valid(!retracted && pinned === (answer?.seq ?? 0));
    statement(decision, pinned || c.seq, arbitrator, 'decision');
    valid(decision.evidence.includes(offer.seq) && (!challenged || decision.evidence.includes(challenged)));
  }
  if (pending) valid(pending.seq > (ruling?.seq ?? answer?.seq ?? c.seq));
  if (phase === 'resolved' || pending?.op === 'execute') {
    valid(ruling && !deal.cancellation);
    if (settlement) valid(settlement.case === c.seq && settlement.decision === ruling.seq
      && settlement.sellerBps === ruling.sellerBps && settlement.delivery === challenged);
  }
}

export function checkRuling(deal, action, now) {
  const { dispute: c, offer } = deal;
  check(c && !c.retracted && c.seq === action.case && offer.agreement === action.agreement, 'CONFLICT');
  check(action.answer === (c.answer?.seq ?? 0) && (c.answer || now >= c.answerDue), 'CONFLICT');
  check(action.evidence.includes(offer.seq) && (!c.delivery || action.evidence.includes(c.delivery)), 'CONFLICT');
}

// Pin the revision and each directly cited event. Do not recursively follow
// references in messages or fetch attachment contents on the reader's behalf.
export function targets(deal, extra = []) {
  const { offer, delivery, dispute: c, cancellation } = deal;
  const seqs = new Set();
  for (const row of [offer, delivery, cancellation, c, c?.answer, c?.ruling]) {
    if (row) seqs.add(row.seq);
    for (const ref of row?.evidence ?? []) seqs.add(ref);
  }
  for (const ref of extra) seqs.add(ref);
  const files = [...(offer?.action.files ?? []), ...(delivery?.files ?? [])];
  const unique = new Map(files.map(f => [f.file + '/' + f.version, f]));
  return { seqs: [...seqs], files: [...unique.values()] };
}

export function verifyTargets(deal, events, extra) {
  const { offer, delivery, cancellation, dispute: c } = deal;
  if (!offer) return valid(events.length === 0);
  const { agreement, quote, action } = offer;
  const { op, space, ...terms } = action;
  function pin(row, type, expected) {
    const event = events.find(item => item.seq === row.seq);
    valid(event && event.op === type && event.actor === row.actor && event.as === row.actor);
    valid(same(event.data, expected(event.data)));
    for (const file of event.data.files ?? []) {
      const upload = events.find(item => matches(item, file));
      valid(upload && upload.seq < row.seq && upload.data.phase === (type === 'offer' ? 'negotiation' : 'funded'));
    }
  }
  pin(offer, op, () => ({ ...terms, agreement, quote }));
  if (delivery) pin(delivery, 'deliver', ({ base }) => ({ base, agreement, note: delivery.note, files: delivery.files }));
  if (cancellation) pin(cancellation, 'cancel', () => ({ agreement }));
  if (c) {
    pin(c, 'challenge', ({ base }) => ({
      base, agreement, delivery: c.delivery, reason: c.reason, evidence: c.evidence, answerDue: c.answerDue,
    }));
    const basis = { agreement, case: c.seq };
    if (c.answer) pin(c.answer, 'answer', () => ({ ...basis, reason: c.answer.reason, evidence: c.answer.evidence }));
    if (c.ruling) {
      const { answer, reason, sellerBps, evidence } = c.ruling;
      pin(c.ruling, 'decide', () => ({ ...basis, answer, reason, sellerBps, evidence }));
    }
  }
  for (const source of [c, c?.answer, c?.ruling, { evidence: extra }]) {
    for (const seq of source?.evidence ?? []) {
      check(events.some(row => row.seq === seq && row.op !== 'request'), 'CONFLICT');
    }
  }
}

// A short reading aid only. Keep the original events alongside it for review.
export function citations(events, page) {
  const buyer = page.role === 'buyer' ? page.creator : page.peer;
  const seller = page.role === 'seller' ? page.creator : page.peer;
  return events.filter(row => row.op !== 'request').map(({ seq, at, op, actor, as, data }) => {
    const speaker = as === buyer ? 'buyer' : as === seller ? 'seller' : 'arbitrator';
    const entry = { seq, at, op, speaker, delegated: actor !== as };
    if (op === 'put') return { ...entry, name: data.name, version: data.version };
    const text = data.text ?? data.terms ?? data.note ?? data.reason ?? data.title;
    if (!text) return entry;
    const points = Array.from(text);
    return { ...entry, excerpt: points.slice(0, 120).join(''), truncated: points.length > 120 };
  });
}

export function guide(deal, site, actor, as, recent) {
  const { buyer, seller, dispute: c, pending, phase, offer, cancellation, paused, delivery, approved } = deal;
  const role = actor !== as ? 'delegate' : actor === site.reviewer ? 'reviewer'
    : actor === site.arbitrator ? 'arbitrator' : actor === buyer ? 'buyer' : 'seller';
  const owner = role === 'buyer' || role === 'seller';
  const next = [];
  const info = { role, simulation: true, rules: site.rules, arbitrator: site.arbitrator,
    reviewer: site.reviewer, policy: site.policy, answerWindowMs, next };
  if (offer) info.plans = compare(offer.action);
  if (role === 'delegate') info.representing = as;
  if (recent) {
    info.state = recent.state;
    info.asOf = recent.now;
    info.capacity = recent.capacity;
  }
  const status = message => ({ ...info, message });
  if (recent?.state === 'closed') return status('Closed. Retained for inspection.');
  if (pending) {
    if (owner) next.push('reconcile');
    return status('Only the original pending instruction can be reconciled.');
  }
  if (phase === 'negotiation') {
    if (owner) {
      next.push('offer');
      if (offer && !approved.includes(actor)) next.push('approve');
      if (actor === buyer && approved.length === 2 && recent?.capacity.canFund !== false) next.push('fund');
    }
    return status('No confirmed coverage. Check terms, approvals and storage admission before funding.');
  }
  if (phase !== 'funded') return status('Final simulation receipt recorded.');
  if (cancellation) {
    info.request = cancellation.seq;
    info.refund = allocation35(offer.action, 0);
    if (owner) next.push(cancellation.actor === actor ? 'withdraw' : 'refund');
  } else if (owner) next.push('cancel');
  if (!c || c.retracted) {
    if (owner) {
      next.push('challenge', paused.includes(actor) ? 'resume' : 'pause');
      if (!paused.length && !cancellation) {
        if (actor === seller && !deal.accepted) next.push('deliver');
        if (actor === buyer && delivery) next.push(deal.accepted ? 'release' : 'accept');
      }
    }
    return status(paused.length || cancellation ? 'Fulfillment is on hold.' : 'Funded. No active challenge.');
  }
  if (c.ruling) {
    info.decision = c.ruling.seq;
    info.allocation = allocation35(offer.action, c.ruling.sellerBps);
    if (owner && actor !== cancellation?.actor) next.push('execute');
    if (cancellation) return status('The requester must withdraw first. The other owner can refund or explicitly decline this request on execution.');
    return status('One human decision recorded. Execution requires a separate owner instruction.');
  }
  info.answerDue = c.answerDue;
  if (recent) info.remainingMs = Math.max(0, c.answerDue - recent.now);
  if (owner && actor === c.actor) next.push('retract');
  if (owner && actor !== c.actor && !c.answer) next.push('answer');
  if (role === 'arbitrator' && (c.answer || info.remainingMs === 0)) next.push('decide');
  if (c.answer) return status('Answer recorded. The named human may decide.');
  if (!recent) return status('Use current to check the response deadline against provider time.');
  return status(info.remainingMs ? 'Awaiting an answer or the deadline.'
    : 'The human may decide. A first answer is still allowed until then. Silence implies no fault.');
}
