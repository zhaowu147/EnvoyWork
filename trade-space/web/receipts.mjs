// Serialize verified postings only. Never copy an event, message, key or file into the bundle.
import { digest } from '/protocol/client.mjs';

const base = ['provider', 'ledger', 'space', 'agreement', 'reference', 'op', 'buyer', 'seller',
  'amount', 'currency', 'plan', 'escrowBps', 'platformBps', 'payment', 'payout', 'delivery', 'quote', 'at'];

export function receiptShape(item, extras = []) {
  const fields = [...base, ...extras];
  return Object.keys(item).length === fields.length && fields.every(field => Object.hasOwn(item, field));
}

export async function offlineCopy(deal, rules) {
  const check = condition => {
    if (!condition) throw Object.assign(new Error(), { code: 'INVALID' });
  };
  check(!deal.pending && deal.funding);
  const receipts = [deal.funding, ...(deal.dispute?.deposits || []), deal.settlement].filter(Boolean).map(item => {
    if (rules === 'trade-3.2') check(receiptShape(item));
    const copy = { ...item, buyer: 'buyer', seller: 'seller' };
    if (item.payer) copy.payer = item.payer === deal.buyer ? 'buyer' : 'seller';
    return copy;
  });
  check(new Set(receipts.map(r => r.reference)).size === receipts.length);
  const bundle = { format: 'trade-receipts-v1', rules, authenticated: false, receipts };
  const text = JSON.stringify(bundle) + '\n';
  const bytes = new TextEncoder().encode(text);
  check(!text.includes('trade1_') && bytes.length <= 32 * 1024);
  return { bytes, hash: await digest(bytes) };
}
