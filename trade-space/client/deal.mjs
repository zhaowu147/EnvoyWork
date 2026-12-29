// Validate the current snapshot independently of the command receipt.
import { isDeepStrictEqual } from 'node:util';
import * as protocol from '../protocol/client.mjs';
import {
  checkRuling, single, targets, verifyRecent, verifyReferences, verifySingle, verifyTargets,
} from './decision.mjs';
import { check } from './files.mjs';
import { verifyBundle, verifyEntry } from './receipts.mjs';
import { checkCaseCommand, checkCaseResult, disputeWrites, verifyCaseEvent, verifyDispute } from './dispute.mjs';

export const dealWrites = new Set([
  'offer', 'approve', 'fund', 'deliver', 'accept', 'release',
  'pause', 'resume', 'cancel', 'withdraw', 'refund', 'reconcile', ...disputeWrites,
]);
const financial = new Set(['fund', 'release', 'refund']);
const positive = n => Number.isSafeInteger(n) && n > 0;
const id = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const valid = condition => check(condition, 'UNAVAILABLE');

function fields(object, names) {
  const keys = names.split(' ');
  valid(object && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key)));
}

async function verifyOffer(site, parties, offer) {
  const { buyer, seller, space } = parties;
  const { provider, ledger } = site;
  const { seq, action } = offer;
  valid(positive(seq) && action?.op === 'offer' && action.space === space && action.base < seq);
  const authority = site.arbitrator ? { arbitrator: site.arbitrator } : {};
  if (single(site)) authority.rules = site.rules;
  const bytes = protocol.agreementBytes({ provider, ledger, buyer, seller, seq, action, ...authority });
  valid(offer.agreement === await protocol.digest(bytes) && isDeepStrictEqual(offer.quote, protocol.quote(action)));
}

function checkEvent(event, page, site, buyer, seller) {
  const { actor, as, seq, op, at, data } = event;
  fields(event, 'seq at actor as op data');
  valid(protocol.isAddress(actor) && protocol.isAddress(as) && positive(seq) && positive(at));
  valid(data && typeof data === 'object' && !Array.isArray(data));
  if (op === 'settled' || disputeWrites.has(op)) return;
  if (op === 'request') valid(actor === as && data.creator === page.creator && data.rules === site.rules);
  else valid(as === buyer || as === seller);
  if (op === 'create') valid(seq === 1 && actor === page.creator && actor === as
    && data.role === page.role && data.rules === site.rules && data.title === page.title);
  if (op === 'admit') valid(actor === page.creator && data.candidate === page.peer);
  if (op === 'put') {
    fields(data, 'file base name version size digest phase');
    valid(id(data.file) && positive(data.version) && data.version === data.base + 1
      && positive(data.size) && data.size <= 1024 * 1024 && typeof data.name === 'string'
      && typeof data.digest === 'string' && /^[0-9a-f]{64}$/.test(data.digest)
      && ['negotiation', 'funded'].includes(data.phase));
    return;
  }
  if (op !== 'say') valid(actor === as);
  valid(['create', 'request', 'admit', 'grant', 'revoke', 'close', 'say'].includes(op) || dealWrites.has(op));
  valid(!Object.hasOwn(data, 'op') && !Object.hasOwn(data, 'space'));
  const action = { op, ...data };
  if (op !== 'create') action.space = page.space;
  if (op === 'offer') {
    delete action.agreement;
    delete action.quote;
  }
  if (op === 'deliver') valid(actor === seller && data.base < seq);
  protocol.signingInput({ v: 1, provider: site.provider, rid: page.space, actor, as, at, action }, false);
}

// A page may start after the original offer. Check what the page establishes,
// but use the current deal, never a history page, to confirm coverage.
export async function verifyDealHistory(page, site) {
  const { creator, peer, space, role } = page;
  const buyer = role === 'buyer' ? creator : peer;
  const seller = role === 'seller' ? creator : peer;
  try {
    let currentOffer;
    const seenReferences = new Set();
    let previous = 0;
    for (const event of page.events) {
      const { op, data, seq, actor, as } = event;
      if (single(site)) {
        valid(seq > previous);
        previous = seq;
        checkEvent(event, page, site, buyer, seller);
      }
      if (disputeWrites.has(op)) {
        verifyCaseEvent(event, page, site, buyer, seller);
        continue;
      }
      if (op !== 'settled' && !dealWrites.has(op)) continue;
      valid(actor === as && peer && (actor === buyer || actor === seller));
      if (op === 'offer') {
        const { agreement, quote, ...terms } = data;
        valid(!Object.hasOwn(terms, 'op') && !Object.hasOwn(terms, 'space'));
        await verifyOffer(site, { space, buyer, seller }, { seq, agreement, quote, action: { op, space, ...terms } });
        currentOffer = data;
      }
      if (op === 'settled') {
        valid(!seenReferences.has(data.reference));
        seenReferences.add(data.reference);
        if (['release', 'fund'].includes(data.op)) valid(actor === buyer);
        if (data.op === 'deposit') valid(data.payer === actor);
        if (data.case) valid(single(site) ? data.case < data.decision
          : data.case < data.proposal && data.proposal < seq);
        if (data.decision) valid(data.decision < seq);
        valid(typeof data.agreement === 'string' && /^[0-9a-f]{64}$/.test(data.agreement));
        if (data.op === 'release') valid(positive(data.delivery) && data.delivery < seq);
        const price = page.sparse && currentOffer?.agreement !== data.agreement ? data : currentOffer ?? data;
        verifyEntry(data, { ...site, space, buyer, seller, agreement: price.agreement, price });
        currentOffer ??= data;
        if (data.case) {
          const opening = page.events.find(e => e.seq === data.case);
          const proposal = page.events.find(e => e.seq === data.proposal);
          const decision = page.events.find(e => e.seq === data.decision);
          if (opening) valid(opening.op === 'challenge' && (data.op === 'refund' || data.delivery === opening.data.delivery));
          if (proposal) valid(proposal.op === 'mediate' && proposal.data.case === data.case);
          const operation = single(site) ? 'decide' : data.decision === data.proposal ? 'mediate' : 'rule';
          if (decision) valid(decision.op === operation
            && decision.data.case === data.case && decision.data.sellerBps === data.sellerBps);
        }
      }
    }
  } catch {
    valid(false);
  }
}

function verifyCoverage(deal, site) {
  const { offer, phase, funding, settlement, pending, cancellation, paused, delivery, accepted } = deal;
  if (pending !== null) {
    fields(pending, pending.op === 'deposit' ? 'reference op seq payer' : 'reference op seq');
    const supported = financial.has(pending.op) || (site.arbitrator && ['deposit', 'execute'].includes(pending.op));
    valid(id(pending.reference) && supported
      && positive(pending.seq) && pending.seq > offer.seq && deal.approved.length === 2);
  }
  if (phase === 'negotiation') {
    valid(funding === null && settlement === null && delivery === null && !paused.length
      && cancellation === null && (!pending || pending.op === 'fund'));
    return;
  }
  const deposits = deal.dispute?.deposits ?? [];
  valid(deal.approved.length === 2 && ['funded', 'released', 'refunded', 'resolved'].includes(phase));
  const receipts = [funding, ...deposits];
  if (settlement !== null) receipts.push(settlement);
  verifyBundle(receipts, { ...site, space: deal.space, buyer: deal.buyer, seller: deal.seller,
    agreement: offer.agreement, price: offer.action });
  if (phase === 'funded') {
    valid(settlement === null);
    if (pending) {
      valid(pending.reference !== funding.reference && pending.op !== 'fund');
      if (pending.op === 'refund') valid(cancellation && pending.seq > cancellation.seq);
      if (pending.op === 'release') valid(accepted && pending.seq > accepted && !paused.length && !cancellation);
    }
    return;
  }
  valid(pending === null && !paused.length && cancellation === null && funding.reference !== settlement?.reference);
  if (phase === 'released') valid(accepted && settlement.delivery === accepted);
  valid(settlement.op === { released: 'release', refunded: 'refund', resolved: 'execute' }[phase]);
}

async function verifySnapshot(deal, site, space, principal) {
  const names = 'space buyer seller ledger phase offer approved delivery accepted paused cancellation pending funding settlement';
  fields(deal, site.arbitrator ? names + ' dispute' : names);
  const { buyer, seller, ledger, offer, delivery, accepted, cancellation } = deal;
  const owner = address => address === buyer || address === seller;
  valid(deal.space === space && ledger === site.ledger && site.simulation === true);
  valid(protocol.isAddress(buyer) && protocol.isAddress(seller) && buyer !== seller
    && !owner(site.reviewer) && !owner(site.arbitrator)
    && (owner(principal) || principal === site.reviewer || (site.arbitrator && principal === site.arbitrator && deal.dispute)));
  for (const list of [deal.approved, deal.paused]) {
    valid(Array.isArray(list) && list.length <= 2 && list.every(owner) && new Set(list).size === list.length);
  }
  if (offer !== null) {
    fields(offer, 'seq actor action agreement quote');
    valid(owner(offer.actor));
    await verifyOffer(site, deal, offer);
  } else {
    valid(!deal.approved.length && deal.phase === 'negotiation' && deal.pending === null);
  }

  if (delivery !== null) {
    fields(delivery, 'seq actor note files');
    valid(delivery.actor === seller && positive(delivery.seq) && delivery.seq > offer.seq);
    const { note, files } = delivery;
    valid(typeof note === 'string' && Buffer.byteLength(note) <= 8192 && Array.isArray(files)
      && files.length <= 12 && (note.trim() || files.length));
    const seen = new Set();
    for (const ref of files) {
      fields(ref, 'file version digest');
      valid(id(ref.file) && !seen.has(ref.file) && positive(ref.version)
        && typeof ref.digest === 'string' && /^[0-9a-f]{64}$/.test(ref.digest));
      seen.add(ref.file);
    }
  }
  valid(accepted === null || (positive(accepted) && accepted === delivery?.seq));
  if (cancellation !== null) {
    fields(cancellation, 'seq actor');
    valid(positive(cancellation.seq) && cancellation.seq > offer.seq && owner(cancellation.actor));
  }
  if (single(site)) verifySingle(deal, site.arbitrator);
  else if (site.arbitrator) verifyDispute(deal, site.arbitrator);
  verifyCoverage(deal, site);
}

export async function checkedDeal(value, site, space, principal) {
  try {
    await verifySnapshot(value, site, space, principal);
    return value;
  } catch {
    valid(false);
  }
}

async function read(channel, identity, as, action) {
  const packet = await protocol.sign(identity, channel.description.provider, action, { as });
  const reply = await channel.execute(packet);
  if (!reply.ok) check(false, reply.error);
  return reply.result;
}

async function readDeal(channel, identity, space, as = identity.address) {
  const result = await read(channel, identity, as, { op: 'deal', space });
  return checkedDeal(result, channel.description, space, as);
}

export async function recentPage(channel, identity, as, space) {
  const action = { op: 'recent', space, before: 0 };
  const page = await read(channel, identity, as, action);
  verifyRecent(action, page);
  await verifyDealHistory(page, channel.description);
  return page;
}

export async function currentView(channel, identity, as, deal, extra = []) {
  const { space, buyer, seller } = deal;
  const recent = await recentPage(channel, identity, as, space);
  valid(recent.creator === (recent.role === 'buyer' ? buyer : seller)
    && recent.peer === (recent.role === 'buyer' ? seller : buyer));
  const { seqs, files } = targets(deal, extra);
  const pinned = new Map();
  for (let i = 0; i < seqs.length; i += 12) {
    const action = { op: 'refer', space, seqs: seqs.slice(i, i + 12), files: i ? [] : files };
    const result = await read(channel, identity, as, action);
    verifyReferences(action, result);
    for (const event of result.events) {
      const prior = pinned.get(event.seq) ?? recent.events.find(e => e.seq === event.seq);
      valid(!prior || isDeepStrictEqual(prior, event));
      pinned.set(event.seq, event);
    }
  }
  const references = [...pinned.values()].sort((a, b) => a.seq - b.seq);
  await verifyDealHistory({ ...recent, sparse: true, events: references }, channel.description);
  verifyTargets(deal, references, extra);
  check(isDeepStrictEqual(deal, await readDeal(channel, identity, space, as)), 'CONFLICT');
  return { deal, recent, references };
}

// Never fill in a missing approval, beneficiary, amount or reference.
export async function beforeCommand(channel, identity, action) {
  const { op, space } = action;
  if (op !== 'approve' && op !== 'reconcile' && !financial.has(op) && !disputeWrites.has(op)) return;
  const deal = await readDeal(channel, identity, space);
  const modern = single(channel.description);
  if (disputeWrites.has(op)) checkCaseCommand(deal, action, identity.address, modern);
  if (modern && ['approve', 'challenge', 'answer', 'decide', 'execute'].includes(op)) {
    const view = await currentView(channel, identity, identity.address, deal, action.evidence);
    if (op === 'decide') checkRuling(deal, action, view.recent.now);
  }
  if (disputeWrites.has(op)) return;
  if (op === 'reconcile') {
    if (deal.pending) check(action.target === deal.pending.reference, 'CONFLICT');
    return;
  }
  const { offer, buyer, seller } = deal;
  check(offer && offer.agreement === action.agreement, 'CONFLICT');
  if (op === 'approve') return;
  const amount = op === 'release' ? offer.quote.sellerNet : offer.quote.buyerTotal;
  check(action.currency === offer.action.currency && action.amount === amount
    && action.payee === (op === 'refund' ? buyer : seller), 'CONFLICT');
  if (op !== 'refund') check(identity.address === buyer, 'DENIED');
  if (op === 'fund') check(deal.approved.length === 2, 'CONFLICT');
  if (op === 'release') check(action.delivery === deal.accepted, 'CONFLICT');
  if (op === 'refund' && deal.cancellation) {
    check(action.request === deal.cancellation.seq, 'CONFLICT');
    check(identity.address !== deal.cancellation.actor, 'DENIED');
  }
}

export async function afterCommand(channel, identity, action, result) {
  const deal = await readDeal(channel, identity, action.space);
  const { offer, delivery } = deal;
  if (action.op === 'offer') {
    // A subsequent proposal may already have replaced the recorded one.
    valid(offer && offer.seq >= result.seq);
    if (offer.seq === result.seq) valid(offer.actor === identity.address && isDeepStrictEqual(offer.action, action));
  }
  if (action.op === 'approve') {
    valid(offer && (offer.seq > result.seq
      || (offer.agreement === action.agreement && deal.approved.includes(identity.address))));
  }
  if (action.op === 'deliver') {
    valid(offer?.agreement === action.agreement && delivery && delivery.seq >= result.seq);
    if (delivery.seq === result.seq) valid(delivery.note === action.note && isDeepStrictEqual(delivery.files, action.files));
  }
  if (action.op === 'accept') valid(offer?.agreement === action.agreement && deal.accepted === action.delivery);
  if (action.op === 'reconcile') {
    const references = [deal.pending, deal.funding, deal.settlement, ...(deal.dispute?.deposits ?? [])];
    valid(references.some(item => item?.reference === action.target));
  }
  if (disputeWrites.has(action.op)) checkCaseResult(deal, action, identity.address, result.seq);
  if (financial.has(action.op)) {
    const receipt = action.op === 'fund' ? deal.funding : deal.settlement;
    valid(offer?.agreement === action.agreement && (receipt?.op === action.op
      || (deal.pending?.op === action.op && deal.pending.seq === result.seq)));
    if (action.op === 'release') valid(deal.accepted === action.delivery);
  }
  return deal;
}
