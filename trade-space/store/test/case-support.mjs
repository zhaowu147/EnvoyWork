import assert from 'node:assert/strict';
import { allocation } from '../../protocol/client.mjs';
import { deal, simulated } from './simulation.mjs';

export const fixture = t => simulated(t, { disputes: true });

export async function funded(site, role = 'buyer', changes = {}) {
  const { buyer, call, approved } = site;
  const order = await approved(role, { amount: 10000, ...changes });
  await call(buyer, order.fund);
  const read = (who = buyer) => call(who, deal(order.space));
  const state = await read();
  assert.equal(state.phase, 'funded');
  assert.equal(state.dispute, null);
  const challenge = { ...order.basis, op: 'challenge', delivery: 0, base: 0,
    evidence: [state.offer.seq], reason: 'Please review the agreed scope.' };
  return { ...order, read, challenge };
}

export async function propose(site, order, sellerBps = 6000) {
  const { buyer, seller, call, arbitrator } = site;
  const opened = await call(buyer, order.challenge);
  const item = { ...order.basis, case: opened.seq };
  const answer = await call(seller, { ...item, op: 'answer', reason: 'Here is my account.', evidence: [] });
  const proposal = await call(arbitrator, { ...item, op: 'mediate', sellerBps,
    reason: 'Consider the partial work.', evidence: [opened.seq, answer.seq] });
  return { ...item, proposal: proposal.seq };
}

export function respond(item, agree) {
  return { ...item, op: 'respond', agree, reason: agree ? 'This is fair.' : 'One section is missing.' };
}

export function deposit(item, who, currency = 'USD') {
  return { ...item, op: 'deposit', payer: who.address, amount: 100, currency };
}

export function ruling(item, sellerBps = 6000) {
  return { ...item, op: 'rule', sellerBps, reason: 'The record supports partial performance.', evidence: [item.proposal] };
}

export function execute(state) {
  const { space, buyer, seller, dispute, offer } = state;
  const final = dispute.ruling ?? dispute.proposal;
  const paid = dispute.ruling ? 100 : 0;
  const { buyerReturn, sellerReturn } = allocation(offer.action, final.sellerBps, paid, paid, Boolean(dispute.ruling));
  return { op: 'execute', space, agreement: offer.agreement, case: dispute.seq, decision: final.seq,
    sellerBps: final.sellerBps, currency: offer.action.currency, buyer, seller, buyerReturn, sellerReturn };
}
