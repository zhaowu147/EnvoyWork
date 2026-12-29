// Optional 3.3 case review. Signing, admission and uncertain command receipts stay with the host.
import { allocation, tariff } from '/protocol/client.mjs';
import { receiptShape } from './receipts.mjs';
const advance = tariff.legacyAdvance;

const titles = {
  challenge: 'Open a case', retract: 'Withdraw case', answer: 'Answer case',
  mediate: 'Propose a split', agree: 'Agree to split', object: 'Object to split',
  deposit: 'Pay advance', rule: 'Record ruling', execute: 'Execute decision',
  decline: 'Decline refund and execute', reconcile: 'Check pending instruction',
};
const decisions = ['mediate', 'rule'];
const withReasons = ['challenge', 'answer', ...decisions, 'agree', 'object'];
const transfers = ['deposit', 'execute'];
const isSeq = n => Number.isSafeInteger(n) && n > 0;
const isShare = n => Number.isInteger(n) && n >= 0 && n <= 10000;
const isReason = s => typeof s === 'string' && s.trim() && new TextEncoder().encode(s).length <= 2048;
const distinct = list => new Set(list).size === list.length;
const paid = (c, who) => c?.deposits.some(entry => entry.payer === who) ? advance : 0;
const agreed = c => c.responses.length === 2 && c.responses.every(entry => entry.agree);
const decision = c => c && (agreed(c) ? c.proposal : c.ruling);

function split(deal, ruling, refund = false) {
  const { offer, buyer, seller, dispute: c } = deal;
  return allocation(offer.action, refund ? 0 : ruling.sellerBps,
    paid(c, buyer), paid(c, seller), !refund && ruling === c.ruling);
}

// Tie all receipts to the signed offer, exact delivery and named parties. The
// arithmetic comes from the same integer protocol helper as the local preview.
export function verifyCase(deal, provider, { requireMatch: check, verifyReceipt, sameTotals }) {
  const { buyer, seller, phase, dispute: c, settlement, pending } = deal;
  const owners = [buyer, seller];
  const posting = transfers.includes(pending?.op);
  const shape = (receipt, extra) => check(receiptShape(receipt, extra));
  if (deal.funding) shape(deal.funding);
  if (settlement && phase !== 'resolved' && !c?.deposits.length) shape(settlement);
  if (c === null) return check(!posting && phase !== 'resolved');
  check(c && phase !== 'negotiation' && owners.includes(c.actor) && typeof c.retracted === 'boolean');
  check(Number.isSafeInteger(c.delivery) && c.delivery >= 0 && c.delivery < c.seq);
  if (!c.retracted) check(c.delivery === (deal.delivery?.seq || 0) && phase !== 'released' && pending?.op !== 'release');

  function statement(item, after, human = false) {
    check(isSeq(item.seq) && item.seq > after && isReason(item.reason) && Array.isArray(item.evidence) &&
      item.evidence.length <= 12 && distinct(item.evidence) && item.evidence.every(n => isSeq(n) && n < item.seq));
    if (human) check(item.actor === provider.arbitrator && item.evidence.length > 0 && isShare(item.sellerBps));
  }
  statement(c, 0);
  if (c.answer) {
    check(owners.includes(c.answer.actor) && c.answer.actor !== c.actor);
    statement(c.answer, c.seq);
  }
  if (c.proposal) {
    check(!c.retracted && c.answer);
    statement(c.proposal, c.answer.seq, true);
  }
  check(Array.isArray(c.responses) && c.responses.length <= 2 && distinct(c.responses.map(r => r.actor)));
  let last = c.proposal?.seq;
  for (const r of c.responses) {
    check(owners.includes(r.actor) && isSeq(r.seq) && r.seq > last && isReason(r.reason) && typeof r.agree === 'boolean');
    last = r.seq;
  }
  const contested = c.responses.length === 2 && !agreed(c);
  check(Array.isArray(c.deposits) && c.deposits.length <= 2 && distinct(c.deposits.map(r => r.payer)));
  for (const r of c.deposits) {
    check(contested && owners.includes(r.payer) && r.case === c.seq && r.proposal === c.proposal.seq && r.fee === advance);
    verifyReceipt(r, 'deposit', deal, provider);
    shape(r, ['case', 'proposal', 'payer', 'fee']);
  }
  if (c.ruling) {
    check(c.deposits.length === 2);
    statement(c.ruling, last, true);
  }
  if (pending?.op === 'deposit') check(contested && owners.includes(pending.payer) && !paid(c, pending.payer));
  const final = decision(c);
  if (pending?.op === 'execute' || phase === 'resolved') check(final && !deal.cancellation);
  if (phase === 'resolved' || (phase === 'refunded' && c.deposits.length)) {
    const refund = phase === 'refunded';
    shape(settlement, ['case', 'proposal', 'buyerDeposit', 'sellerDeposit', 'allocation',
      ...(refund ? [] : ['decision', 'sellerBps'])]);
    check(settlement.case === c.seq && settlement.proposal === c.proposal.seq &&
      settlement.buyerDeposit === paid(c, buyer) && settlement.sellerDeposit === paid(c, seller) &&
      (refund || (settlement.decision === final.seq && settlement.sellerBps === final.sellerBps)) &&
      sameTotals(settlement.allocation, split(deal, final, refund)));
  }
  check(distinct([deal.funding, ...c.deposits, settlement, pending].filter(Boolean).map(r => r.reference)));
}

function available(deal, owner, arbitrating) {
  const { pending, cancellation, dispute: c } = deal;
  if (deal.phase !== 'funded') return [];
  if (pending) return owner && transfers.includes(pending.op) ? ['reconcile'] : [];
  if (!c || c.retracted) return owner ? ['challenge'] : [];
  if (arbitrating) {
    if (c.answer && !c.proposal) return ['mediate'];
    return c.deposits.length === 2 && !c.ruling ? ['rule'] : [];
  }
  if (!owner) return [];
  if (!c.proposal) {
    if (owner === c.actor) return ['retract'];
    return c.answer ? [] : ['answer'];
  }
  if (!c.responses.some(r => r.actor === owner)) return ['agree', 'object'];
  if (decision(c)) {
    if (!cancellation) return ['execute'];
    return cancellation.actor === owner ? [] : ['decline'];
  }
  return c.responses.length === 2 && !paid(c, owner) ? ['deposit'] : [];
}

export function openCase({ deal, page, owner, provider, arbitrating, incomplete, commit, evidence, ui }) {
  const { check, button, address, escape, date, total, percent, decimal, parties, person, problem, minor, promptFor } = ui;
  const { space, phase, buyer, seller, dispute: c, pending, cancellation, settlement, offer } = deal;
  const visible = phase === 'funded' || Boolean(c);
  const active = phase === 'funded' && c && !c.retracted;
  const actions = page.state === 'open' ? available(deal, owner, arbitrating) : [];
  const final = decision(c);
  const entries = new Map(page.events.filter(e => e.op !== 'request').map(e => [e.seq, e]));
  const opposed = c?.responses.some(r => !r.agree);
  const other = who => who === buyer ? seller : buyer;
  const author = who => who === provider.arbitrator ? 'Human arbitrator' : person(who);
  const handles = op => op === 'reconcile' ? transfers.includes(pending?.op) :
    op === 'respond' || Object.hasOwn(titles, op);
  let draft;

  function authority() {
    return `<section class="submission"><h3>Human review</h3>
      <p>Either owner can refer a funded order. This named arbitrator can then inspect the entire space,
      including previous files. Access is logged and continues after withdrawal or closure.${address(provider.arbitrator)}</p>
      <p>A split you both accept costs nothing extra. After an objection, each owner can advance ${total(advance)}.
      A formal ruling needs both advances. The combined cost is ${total(advance)}. The buyer covers the seller’s
      percentage of that cost and the seller covers the rest.</p>
      <p>Either owner may then execute the decision. Silence leaves funds in escrow.</p></section>`;
  }

  function amounts(a) {
    return `<div class="returns"><div class="decision-amount"><span>Buyer receives</span><strong>${total(a.buyerReturn)}</strong></div>
      <div class="decision-amount"><span>Seller receives</span><strong>${total(a.sellerReturn)}</strong></div></div>`;
  }
  const summary = a => `Buyer ${total(a.buyerReturn)}, seller ${total(a.sellerReturn)}.`;
  const refundText = () => summary(split(deal, null, true));
  const refundPreview = () => amounts(split(deal, null, true)) +
    '<p>All fees and advances return to their original payers.</p>';

  function breakdown(a, buyerPaid, sellerPaid) {
    const row = (what, left, right) => `<tr><th scope="row">${what}</th><td>${decimal(left)}</td><td>${decimal(right)}</td></tr>`;
    return `<div class="costs"><table><caption>Amounts in ${offer.action.currency}</caption>
      <thead><tr><th scope="col">Split</th><th scope="col">Buyer</th><th scope="col">Seller</th></tr></thead>
      <tbody>${row('Principal', a.buyerPrincipal, a.sellerPrincipal)}
      ${row('After fees', a.buyerRefund, a.sellerPayout)}
      ${row('Advanced', buyerPaid, sellerPaid)}
      ${row('Review cost', a.buyerCost, a.sellerCost)}
      ${row('Advance back', buyerPaid - a.buyerCost, sellerPaid - a.sellerCost)}</tbody></table>
      <p class="small">Fees kept · escrow ${total(a.keptEscrow)}, platform ${total(a.keptPlatform)},
      payment ${total(a.keptPayment)}, payout ${total(a.keptPayout)}.</p></div>`;
  }

  function receipt(r) {
    const title = r.op === 'deposit' ? `${person(r.payer)} advance · ${total(r.fee)}` :
      r.op === 'refund' ? 'Full refund and returned advances' : `Decision #${r.decision} executed`;
    return `<details><summary>${title}</summary>
      <p>Simulated ledger receipt · ${date(r.at)}</p><p>Case #${r.case} · Proposal #${r.proposal}</p>
      ${r.allocation ? amounts(r.allocation) + breakdown(r.allocation, r.buyerDeposit, r.sellerDeposit) + parties() :
        '<p>Payer' + address(r.payer) + '</p>'}
      <p class="small">Reference ${escape(r.reference)}</p><p class="small">Ledger ${escape(r.ledger)}</p>
      <p class="small">Operator ${escape(r.provider)}</p><p class="small">Space ${escape(space)}</p>
      <p class="small">Agreement ${escape(r.agreement)}</p></details>`;
  }

  function outcome() {
    if (phase === 'released') return ['Payment released', 'See Agreement for the seller payout.'];
    if (phase === 'resolved') return ['Decision executed', summary(settlement.allocation)];
    return ['Buyer refunded', refundText() + ' All fees were reversed.'];
  }

  function next() {
    if (phase !== 'funded') return outcome();
    if (pending) return ['Awaiting a receipt', transfers.includes(pending.op) ?
      `The ${pending.op === 'deposit' ? 'advance' : 'settlement'} is unconfirmed. Either owner can check the original instruction.` :
      'Check the pending instruction in Agreement.'];
    if (!active) return [c ? 'Case withdrawn' : 'Need help with an order?',
      'Opening a case pauses ordinary fulfillment. Both owners can explain what happened. The named human arbitrator can then propose a split.'];
    if (final) return [c.ruling ? 'Ruling recorded' : 'Split agreed',
      cancellation ? `${person(cancellation.actor)} requested a full refund (#${cancellation.seq}). The requester can withdraw it.
        The other owner can approve the refund or decline it and execute decision #${final.seq}.` :
        'Funds stay in escrow until an owner requests execution or both owners agree to a full refund.'];
    if (!c.answer) return ['Waiting for an answer', `The ${person(other(c.actor)).toLowerCase()} can give their account. Silence keeps funds on hold.`];
    if (!c.proposal) return ['Ready for mediation', 'Both accounts are in. The named arbitrator can now propose a split.'];
    if (opposed && c.responses.length < 2) return ['Split contested',
      `The objection is final. Waiting for the ${person(other(c.responses[0].actor)).toLowerCase()} to respond.
      A response costs nothing and cannot restore the proposed settlement. Formal review then requires a separate ${total(advance)} advance from each owner.`];
    if (c.responses.length < 2) return ['Review the proposed split', c.responses.length ?
      `Waiting for the ${person(other(c.responses[0].actor)).toLowerCase()} to respond. Each owner can respond only once.` :
      'Each owner can respond once. If both agree, there is no extra fee.'];
    if (c.deposits.length < 2) return ['Split contested', `Formal review needs ${total(advance)} from each owner.
      Waiting for ${[buyer, seller].filter(who => !paid(c, who)).map(person).join(' and ')}. Until then, escrow stays on hold.`];
    return ['Ready for a ruling', 'Both advances are confirmed. Only the named human arbitrator can rule.'];
  }

  const { citations } = evidence;

  function record(item, title) {
    if (!item) return '';
    const event = entries.get(item.seq);
    return `<article class="entry"><h3>${title} #${item.seq}</h3>
      <small>${author(item.actor)}${event ? ' · ' + date(event.at) : ''}</small>
      <p class="record">${escape(item.reason)}</p>${citations(item.evidence)}</article>`;
  }

  function panel() {
    const [title, note] = next();
    let controls = '';
    const choosing = active && cancellation && final && owner && !pending;
    if (incomplete && actions.length && !pending) controls = '<p>Load all remaining events before deciding.</p>';
    else {
      if (choosing) {
        const self = cancellation.actor === owner;
        controls = `<p>Full refund · ${refundText()}</p>
          ${button('deal', self ? 'Withdraw request' : 'Confirm full refund', self ? 'withdraw' : 'refund', 'link')}`;
      }
      controls += actions.map((op, i) => button('case', titles[op], op,
        i || ['retract', 'decline', 'agree'].includes(op) ? 'link' : 'primary')).join('');
    }
    const proposal = c?.proposal;
    const current = final || proposal;
    const a = current && (final ? split(deal, final) : allocation(offer.action, current.sellerBps, 0, 0, false));
    const preview = !settlement && a && (final || !opposed) ? `<section class="submission">
      <h3>${final ? 'Decision' : 'Proposal'} #${current.seq} · ${percent(current.sellerBps)} to seller</h3>
      <p class="record">${escape(current.reason)}</p>${citations(current.evidence)}
      ${!final ? '<p class="small">If both agree, before any advances</p>' : ''}
      ${amounts(a)}<details><summary>How the split works</summary>
      ${breakdown(a, final ? paid(c, buyer) : 0, final ? paid(c, seller) : 0)}</details></section>` : '';
    return `<div class="deal"><h2>${title}</h2><p>${note}</p>
      ${pending ? `<p class="small">Instruction #${pending.seq} · ${escape(pending.reference)}</p>` : ''}
      ${preview}
      ${controls ? `<div class="tools">${controls}</div>` : ''}
      ${active && !choosing && !pending ? '<p class="small">Both owners can still agree on a full refund in Agreement.</p>' : ''}
      ${evidence.selected()}
      ${settlement?.allocation ? receipt(settlement) : ''}
      ${c ? `<section class="section"><h3>Case #${c.seq} · ${c.delivery ? 'Delivery #' + c.delivery : 'No delivery yet'}</h3>
        ${c.retracted ? '<p>Withdrawn. See History for all earlier events.</p>' : ''}
        ${record(c, 'Referral')}${record(c.answer, 'Answer')}
        ${c.proposal && (!preview || c.ruling) ? record(c.proposal, (opposed ? 'Historical proposal · ' : 'Proposal · ') + percent(c.proposal.sellerBps) + ' to seller') : ''}
        ${c.responses.map(r => record(r, r.agree ? 'Agreed' : 'Objected')).join('')}
        ${c.deposits.map(receipt).join('')}
        ${c.ruling && !preview ? record(c.ruling, 'Ruling · ' + percent(c.ruling.sellerBps) + ' to seller') : ''}</section>` : ''}
      <details><summary>Review authority and costs</summary>${authority()}</details></div>`;
  }

  function command(key) {
    if (key === 'reconcile') return { op: key, space, target: pending.reference };
    const action = { op: key, space, agreement: offer.agreement };
    if (key === 'challenge') return { ...action, base: c?.seq || 0, delivery: deal.delivery?.seq || 0 };
    action.case = c.seq;
    if (['answer', 'retract', 'mediate'].includes(key)) return action;
    if (key === 'execute' || key === 'decline') {
      const { buyerReturn, sellerReturn } = split(deal, final);
      return { ...action, op: 'execute', decision: final.seq, sellerBps: final.sellerBps,
        currency: offer.action.currency, buyer, seller, buyerReturn, sellerReturn,
        ...(key === 'decline' ? { decline: cancellation.seq } : {}) };
    }
    action.proposal = c.proposal.seq;
    if (key === 'rule') return action;
    if (key === 'deposit') return { ...action, payer: owner, amount: advance, currency: offer.action.currency };
    return { ...action, op: 'respond', agree: key === 'agree' };
  }

  function editDraft() {
    const { key, action } = draft;
    const human = decisions.includes(key);
    const picker = action.op === 'respond' ? '' : evidence.picker(action.evidence);
    const context = key === 'challenge' ? (action.delivery ? 'Delivery #' + action.delivery : 'No delivery yet') :
      `Case #${c.seq}${action.proposal ? ' · Proposal #' + action.proposal : ''}`;
    promptFor(titles[key], `<p class="small">${context} · These notes stay local until you confirm.</p>
      ${human ? `<label>Seller share (%)<input name="share" inputmode="decimal" required placeholder="0 to 100"
        value="${isShare(action.sellerBps) ? decimal(action.sellerBps) : ''}"></label>` : ''}
      <label>Reason<textarea name="reason" rows="4" required maxlength="2048">
${escape(action.reason || '')}</textarea></label>${picker}`, 'draft-case', 'Review details');
  }

  function review(data) {
    const { action, key } = draft;
    const reason = data.get('reason');
    if (!isReason(reason)) problem('Give a reason in 1 to 2,048 UTF-8 bytes.');
    if (action.op !== 'respond') {
      const evidence = data.getAll('evidence').map(Number);
      if (evidence.length > 12 || !distinct(evidence) || !evidence.every(seq => entries.has(seq))) {
        problem('Choose up to 12 distinct shared events.');
      }
      if (decisions.includes(key)) {
        if (!evidence.length) problem('Cite at least one shared event for this decision.');
        const share = minor(data.get('share'));
        if (!isShare(share)) problem('Enter a percentage from 0 to 100 with at most two decimal places.');
        action.sellerBps = share;
      }
      action.evidence = evidence;
    }
    action.reason = reason;
    confirm();
  }

  function confirm() {
    const { action, key } = draft;
    const target = key === 'reconcile' ? pending.op : action.op;
    const executing = target === 'execute';
    const formal = key === 'rule' || (executing && Boolean(c.ruling));
    const bps = executing ? final.sellerBps : action.op === 'respond' ? c.proposal.sellerBps : action.sellerBps;
    const historical = action.op === 'respond' && opposed;
    const a = !historical && isShare(bps) && allocation(offer.action, bps, paid(c, buyer), paid(c, seller), formal);
    const payer = key === 'reconcile' ? pending.payer : owner;
    let content = '<p class="small">Simulation only. No real funds will move.</p>';
    if (a) content += amounts(a);
    if (target === 'deposit') content += `<div class="decision-amount"><span>${person(payer)} advances</span>
        <strong>${total(advance)}</strong></div>${address(payer)}
        <p>Both advances are needed for a ruling. They cover one combined cost of ${total(advance)}.
        The remainder goes back to the payers on execution. A joint refund reverses all advances.</p>`;
    if (key === 'reconcile') content += `<p>Pending reference ${escape(pending.reference)}</p>`;
    if (key !== 'challenge') content += `<p>Case #${c.seq}${c.proposal ? ' · Proposal #' + c.proposal.seq : ''}</p>`;
    if (executing) content += `<p>Decision #${final.seq} · ${c.ruling ? 'Human ruling' : 'Agreed split'}</p>
      <p class="record">${escape(final.reason)}</p>${parties()}`;
    if (key === 'challenge') content += `<p>${action.delivery ? 'Delivery #' + action.delivery : 'No delivery yet'}</p>${authority()}`;
    if (action.op === 'respond') content += `<p class="record">${escape(c.proposal.reason)}</p>${citations(c.proposal.evidence)}
      ${historical ? `<p>This historical proposal is already contested. Your response cannot settle it. It costs nothing now.
        Each owner must separately advance ${total(advance)} to proceed to a ruling.</p>` :
        '<p>Only two agreements make this split executable. An objection opens the option of formal review.</p>'}`;
    if (a) content += `<p>Seller share · ${percent(bps)}. ${formal ? 'Includes both advance returns.' : 'No extra review fee.'}</p>
      ${breakdown(a, paid(c, buyer), paid(c, seller))}`;
    if (action.reason) content += `<h3>Your reason</h3><p class="record">${escape(action.reason)}</p>
      ${citations(action.evidence)}${button('case-edit', 'Edit draft', '', 'link')}`;
    if (action.decline) content += `<p>Full refund instead · ${refundText()}</p>
      ${check(`I decline refund request #${action.decline} from the ${person(cancellation.actor).toLowerCase()}.`)}`;
    const consent = {
      challenge: 'I refer this entire space for human review and put ordinary delivery and payment on hold.',
      retract: 'I withdraw my case. Earlier pauses and refund requests remain in place.',
      answer: 'I share this answer with both sides and the named arbitrator.',
      mediate: `I propose this split for review. ${a ? summary(a) : ''} No funds move yet.`,
      agree: historical ? 'I support this historical proposal. My response cannot make it executable.' : `I accept proposal #${c?.proposal?.seq}. ${a ? summary(a) : ''} This is my only response.`,
      object: `I object to proposal #${c?.proposal?.seq}. This is my only response.`,
      rule: `I record this final ruling. ${a ? summary(a) : ''} Either owner may execute it separately.`,
      deposit: `I authorize my ${total(advance)} advance for case #${c?.seq}.`,
      reconcile: 'Check the original instruction. If absent, the ledger may receive the same authorized instruction again.',
    }[key];
    const instruction = key === 'reconcile' ?
      `${consent} ${executing ? summary(a) : person(payer) + ' advance · ' + total(advance)}` :
      executing ? `Execute #${final.seq}. ${summary(a)}` : consent;
    promptFor(titles[key], content + check(instruction), 'confirm-case', titles[key]);
  }

  function begin(key) {
    if (!actions.includes(key) || (incomplete && !pending)) problem('Refresh and verify the complete record first.');
    draft = { key, action: command(key) };
    return withReasons.includes(key) ? editDraft() : confirm();
  }

  async function submitForm(form, data) {
    if (!draft || !actions.includes(draft.key)) problem('Review the current case first.');
    if (form === 'draft-case') return review(data);
    await commit(draft.action);
  }

  function eventDetails(op, data) {
    const labels = {
      challenge: 'Opened case', retract: 'Withdrew case', answer: 'Answered case',
      mediate: 'Proposed a split', respond: data.agree ? 'Agreed to split' : 'Objected to split',
      deposit: 'Authorized advance', rule: 'Recorded ruling', execute: 'Authorized execution',
    };
    return `<strong>${labels[op]}</strong>
      ${data.case ? `<p>Case #${data.case}</p>` : ''}
      ${data.delivery ? `<p>Delivery #${data.delivery}</p>` : ''}
      ${data.proposal ? `<p>Proposal #${data.proposal}</p>` : ''}
      ${data.decline ? `<p>Declined refund request #${data.decline}</p>` : ''}
      ${data.decision ? `<p>Decision #${data.decision}</p>${amounts(data)}` : ''}
      ${isShare(data.sellerBps) ? `<p>Seller share · ${percent(data.sellerBps)}</p>` : ''}
      ${data.payer ? `<p>Advance · ${total(data.amount)}${address(data.payer)}</p>` : ''}
      ${data.reason ? `<p class="record">${escape(data.reason)}</p>` : ''}${citations(data.evidence)}`;
  }

  return {
    visible, active, panel, receipt, outcome, authority, refundPreview, refundText,
    cite: actions.some(op => ['challenge', 'answer', 'mediate', 'rule'].includes(op)) ? evidence.cite : undefined, limit: 12,
    handles, eventDetails, begin, editDraft, submitForm, clearDraft: () => { draft = undefined; },
    message: op => pending ? 'Instruction recorded. The ledger outcome is still unconfirmed.' :
      op === 'deposit' ? 'The ledger confirmed the advance.' : 'Recorded. ' + next()[0] + '.',
  };
}
