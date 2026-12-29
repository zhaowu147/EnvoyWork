// These are accounting checks on a simulator's records. No independent
// institution signature or proof of a real payment exists in this protocol.
import { isDeepStrictEqual as same } from 'node:util';
import * as protocol from '../protocol/client.mjs';
import { check, decode, readFile, writeFresh } from './files.mjs';

const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const valid = condition => check(condition, 'UNAVAILABLE');
const notice = 'Private simulation copy. No independent institution authentication or live status.';
const maxBytes = 32 * 1024;
const advance = protocol.tariff.legacyAdvance;

export function split(input) {
  check(input && typeof input === 'object');
  if (input.rules === 'trade-3.5') {
    check(!['buyerDeposit', 'sellerDeposit', 'formal'].some(key => Object.hasOwn(input, key)));
    return protocol.allocation35(input, input.sellerBps);
  }
  check(input.rules === undefined || input.rules === 'trade-3.3');
  return protocol.allocation(input, input.sellerBps, input.buyerDeposit, input.sellerDeposit, input.formal);
}

function extraFields(item, rules) {
  const { op, delivery, proposal, payer, decision, sellerBps, buyerDeposit, sellerDeposit } = item;
  if (op === 'execute' && rules === 'trade-3.5') {
    valid(positive(item.case) && positive(decision) && decision > item.case);
    valid(Number.isSafeInteger(delivery) && delivery >= 0 && delivery < item.case);
    return { case: item.case, decision, sellerBps, allocation: protocol.allocation35(item, sellerBps) };
  }
  const advancedRefund = op === 'refund' && Object.hasOwn(item, 'case');
  if (!advancedRefund && op !== 'deposit' && op !== 'execute') {
    valid(op === 'release' ? positive(delivery) : ['fund', 'refund'].includes(op) && delivery === null);
    return {};
  }
  valid(rules === 'trade-3.3' && positive(item.case) && positive(proposal) && proposal > item.case);
  const related = { case: item.case, proposal };
  if (advancedRefund) valid(delivery === null && (buyerDeposit === advance || sellerDeposit === advance));
  else valid(Number.isSafeInteger(delivery) && delivery >= 0 && delivery < item.case);
  if (op === 'deposit') {
    valid(payer === item.buyer || payer === item.seller);
    return { ...related, payer, fee: advance };
  }
  const totals = { buyerDeposit, sellerDeposit };
  if (advancedRefund) {
    return { ...related, ...totals, allocation: protocol.allocation(item, 0, buyerDeposit, sellerDeposit, false) };
  }
  valid(positive(decision) && decision >= proposal);
  const formal = decision !== proposal;
  if (!formal) valid(buyerDeposit === 0 && sellerDeposit === 0);
  return {
    ...related, decision, sellerBps, ...totals,
    allocation: protocol.allocation(item, sellerBps, buyerDeposit, sellerDeposit, formal),
  };
}

// Every expected field comes from the approved terms, a checked reference,
// or a recomputation. Reject unknown fields before printing or copying.
export function verifyEntry(item, { rules, provider, ledger, space, buyer, seller, agreement, price }) {
  valid(id(item?.reference) && positive(item.at));
  const { amount, currency, plan, escrowBps, platformBps, payment, payout } = price;
  valid(same(item, {
    provider, ledger, space, buyer, seller, agreement, amount, currency, plan, escrowBps, platformBps, payment, payout,
    op: item.op, delivery: item.delivery, reference: item.reference, at: item.at,
    quote: protocol.quote(price), ...extraFields(item, rules),
  }));
}

export function advances(deposits, buyer, seller) {
  return {
    buyerDeposit: deposits.some(item => item.payer === buyer) ? advance : 0,
    sellerDeposit: deposits.some(item => item.payer === seller) ? advance : 0,
  };
}

export function verifyBundle(items, context) {
  valid(Array.isArray(items) && items.length >= 1 && items.length <= 4 && items[0]?.op === 'fund');
  const references = new Set();
  const deposits = [];
  for (const [i, item] of items.entries()) {
    verifyEntry(item, context);
    valid(!references.has(item.reference));
    references.add(item.reference);
    if (!i) continue;
    if (item.op === 'deposit') {
      valid(!deposits.some(d => d.payer === item.payer));
      valid(deposits.every(d => d.delivery === item.delivery && d.case === item.case && d.proposal === item.proposal));
      deposits.push(item);
      continue;
    }
    valid(i === items.length - 1 && ['release', 'refund', 'execute'].includes(item.op));
    if (context.rules === 'trade-3.5') continue;
    if (deposits.length || item.op === 'execute' || item.case !== undefined) {
      const { buyerDeposit, sellerDeposit } = advances(deposits, context.buyer, context.seller);
      valid(item.buyerDeposit === buyerDeposit && item.sellerDeposit === sellerDeposit);
      valid(deposits.every(d => d.case === item.case && d.proposal === item.proposal
        && (item.op === 'refund' || d.delivery === item.delivery)));
    }
  }
}

function checkCopy(copy) {
  const { rules, receipts } = copy;
  valid(['trade-3.2', 'trade-3.3', 'trade-3.5'].includes(rules));
  valid(same(copy, { format: 'trade-receipts-v1', rules, authenticated: false, receipts }));
  const price = receipts[0];
  const { provider, ledger, space, agreement } = price;
  valid(id(provider) && id(ledger) && ledger !== provider && id(space)
    && typeof agreement === 'string' && /^[a-f0-9]{64}$/.test(agreement));
  verifyBundle(receipts, { rules, provider, ledger, space, agreement, price, buyer: 'buyer', seller: 'seller' });
}

// Export the verified entries only. Derive role labels before serializing so
// neither addresses nor content from the space appear in the local copy.
export async function saveReceipts(deal, rules, output) {
  check(deal.funding && !deal.pending, 'CONFLICT');
  const receipts = [deal.funding, ...(deal.dispute?.deposits ?? []), deal.settlement].filter(Boolean)
    .map(item => {
      const entry = { ...item, buyer: 'buyer', seller: 'seller' };
      if (item.payer) entry.payer = item.payer === deal.buyer ? 'buyer' : 'seller';
      return entry;
    });
  const copy = { format: 'trade-receipts-v1', rules, authenticated: false, receipts };
  checkCopy(copy);
  const bytes = Buffer.from(JSON.stringify(copy) + '\n');
  check(bytes.length <= maxBytes, 'LIMIT');
  const digest = await protocol.digest(bytes);
  writeFresh(output, bytes);
  return { notice, authenticated: false, count: receipts.length, digest };
}

export async function showReceipts(input, expected) {
  const bytes = readFile(input, maxBytes, true);
  const digest = await protocol.digest(bytes);
  if (expected !== undefined) {
    check(/^[a-f0-9]{64}$/.test(expected));
    check(expected === digest, 'CONFLICT');
  }
  const copy = decode(bytes);
  try { checkCopy(copy); } catch { check(false); }
  return { notice, digest, ...copy };
}
