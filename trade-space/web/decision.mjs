// The named human records one decision. Only an owner can request settlement.
import { allocation35, answerWindowMs } from '/protocol/client.mjs';
import { receiptShape } from './receipts.mjs';

const titles = {
  challenge: 'Open a case', retract: 'Withdraw case', answer: 'Answer case', decide: 'Record decision',
  execute: 'Execute decision', decline: 'Decline refund and execute', reconcile: 'Check pending instruction',
};
const written = ['challenge', 'answer', 'decide'];
const positive = n => Number.isSafeInteger(n) && n > 0;
const share = n => Number.isInteger(n) && n >= 0 && n <= 10000;
const reason = s => typeof s === 'string' && s.trim() && new TextEncoder().encode(s).length <= 2048;
const distinct = list => new Set(list).size === list.length;
const same = (a, b) => a === b || Boolean(a && b && typeof a === 'object' && typeof b === 'object' &&
  Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key])));

export function verifyCase(deal, provider, { requireMatch: check, sameTotals }) {
  const { buyer, seller, dispute: c, settlement, pending, phase, offer, funding, delivery } = deal;
  check(pending?.op !== 'deposit' && (!funding || receiptShape(funding)));
  check(distinct([funding, settlement, pending].filter(Boolean).map(item => item.reference)));
  if (settlement && phase !== 'resolved') check(receiptShape(settlement));
  if (phase === 'resolved' || pending?.op === 'execute') check(c?.ruling && !deal.cancellation);
  if (c === null) return;
  check(c && typeof c.retracted === 'boolean' && [buyer, seller].includes(c.actor) && phase !== 'negotiation');
  check(positive(c.answerDue) && Number.isSafeInteger(c.delivery) && c.delivery >= 0 && c.delivery < c.seq);
  check(!['responses', 'proposal', 'deposits'].some(key => Object.hasOwn(c, key)));
  if (!c.retracted) check(c.delivery === (delivery?.seq || 0) && phase !== 'released' && pending?.op !== 'release');
  function statement(item, after) {
    check(positive(item.seq) && item.seq > after && reason(item.reason) && Array.isArray(item.evidence) &&
      item.evidence.length <= 12 && distinct(item.evidence) && item.evidence.every(n => positive(n) && n < item.seq));
  }
  statement(c, offer.seq);
  if (c.answer) {
    check(c.answer.actor === (c.actor === buyer ? seller : buyer));
    statement(c.answer, c.seq);
  }
  const result = c.ruling;
  if (!result) return;
  statement(result, c.answer?.seq || c.seq);
  check(!c.retracted && result.actor === provider.arbitrator && result.answer === (c.answer?.seq || 0) &&
    share(result.sellerBps) && result.evidence.includes(offer.seq) && (!c.delivery || result.evidence.includes(c.delivery)));
  if (phase === 'resolved') {
    check(receiptShape(settlement, ['case', 'decision', 'sellerBps', 'allocation']) &&
      settlement.case === c.seq && settlement.decision === result.seq && settlement.sellerBps === result.sellerBps &&
      sameTotals(settlement.allocation, allocation35(offer.action, result.sellerBps)));
  }
}

// Join targeted entries to the verified deal before enabling a decision. Older
// pages need not include the funding event. Each immutable put has its own phase.
export function matchReferences(page, { offer, delivery, dispute: c }) {
  if (!offer) return true;
  function matches(item, op, fields) {
    const event = page.records.get(item.seq);
    return event?.op === op && event.actor === item.actor && event.as === item.actor &&
      Object.entries(fields).every(([key, value]) => same(event.data[key], value));
  }
  const { op, space, ...terms } = offer.action;
  const { agreement } = offer;
  if (!matches(offer, 'offer', { ...terms, agreement, quote: offer.quote })) return false;
  if (delivery && !matches(delivery, 'deliver', { agreement, note: delivery.note, files: delivery.files })) return false;
  if (!c) return true;
  for (const [entry, type] of [[c, 'challenge'], [c.answer, 'answer'], [c.ruling, 'decide']]) {
    if (!entry) continue;
    const fields = { reason: entry.reason, evidence: entry.evidence };
    if (entry === c) Object.assign(fields, { delivery: c.delivery, answerDue: c.answerDue });
    else fields.case = c.seq;
    if (entry === c.ruling) Object.assign(fields, { answer: entry.answer, sellerBps: entry.sellerBps });
    if (!matches(entry, type, { ...fields, agreement }) ||
        entry.evidence.some(n => !page.records.has(n) || page.records.get(n).op === 'request')) return false;
  }
  return page.records.get(c.seq).at + answerWindowMs === c.answerDue &&
    (!c.ruling || c.answer || page.records.get(c.ruling.seq).at >= c.answerDue);
}

export function available(deal, owner, arbitrating, now) {
  const { pending, cancellation, dispute: c } = deal;
  if (deal.phase !== 'funded') return [];
  if (pending) return owner && pending.op === 'execute' ? ['reconcile'] : [];
  if (!c || c.retracted) return owner ? ['challenge'] : [];
  if (arbitrating) return !c.ruling && (c.answer || now >= c.answerDue) ? ['decide'] : [];
  if (!owner) return [];
  if (!c.ruling) {
    if (owner === c.actor) return ['retract'];
    return c.answer ? [] : ['answer'];
  }
  if (!cancellation) return ['execute'];
  return cancellation.actor === owner ? [] : ['decline'];
}

export function openCase({ deal, provider, page, owner, arbitrating, incomplete, commit, evidence, ui }) {
  const { check, button, address, escape, date, total, percent, decimal, parties, person, problem, minor,
    promptFor, attachments } = ui;
  const { space, buyer, seller, phase, pending, cancellation, dispute: c, offer, delivery, settlement } = deal;
  const final = c?.ruling;
  const active = phase === 'funded' && c && !c.retracted;
  const actions = page.state === 'open' ? available(deal, owner, arbitrating, page.now) : [];
  const required = actions.includes('decide') ? [offer.seq, delivery?.seq].filter(Boolean) : [];
  const hours = answerWindowMs / 3600000;
  const returns = bps => allocation35(offer.action, bps);
  const summary = a => `Buyer ${total(a.buyerReturn)}, seller ${total(a.sellerReturn)}.`;
  let draft;

  function authority() {
    return `<section class="submission"><h3>One human decision</h3>
      <p>The reviewer can inspect every event and version after admission. This named arbitrator gets the whole
      record on referral. Access is logged and continues after closure. Records remain for the life of this store.
      ${address(provider.arbitrator)}</p>
      <p>Either owner may refer a funded order. The other can answer once. After the answer or ${hours} hours,
      the arbitrator may decide. An answer is still welcome until then. Silence proves nothing. Delivery of notices is not guaranteed.</p>
      <p>Review is included. No advance or extra charge. The seller’s share determines the portion of original fees kept.
      Either owner may execute the decision separately. A joint refund reverses all fees before execution.</p></section>`;
  }

  function basis() {
    return `<section class="basis"><div><h3>Approved terms #${offer.seq}</h3>
      <p class="record">${escape(offer.action.terms)}</p>${attachments(offer.action.files)}</div>
      <div>${delivery ? `<h3>Delivery #${delivery.seq}</h3><p class="record">${escape(delivery.note)}</p>
        ${attachments(delivery.files)}` : '<h3>No delivery recorded</h3>'}</div></section>`;
  }

  function timing() {
    if (!active || final) return '';
    if (c.answer) return `<p>Answer #${c.answer.seq} received. The arbitrator may decide now.</p>`;
    const remaining = Math.ceil((c.answerDue - page.now) / 60000);
    const when = remaining > 0 ? `${Math.floor(remaining / 60)} h ${remaining % 60} min left at last check` :
      'The arbitrator may decide now';
    return `<p>Answer window ends ${date(c.answerDue)} · ${when}.</p>
      <p class="small">Refresh to check the time. The other owner can answer until a decision is recorded.
      Silence implies neither fault nor consent.</p>`;
  }

  function amounts(a) {
    return `<div class="returns"><div class="decision-amount"><span>Buyer receives</span><strong>${total(a.buyerReturn)}</strong></div>
      <div class="decision-amount"><span>Seller receives</span><strong>${total(a.sellerReturn)}</strong></div></div>`;
  }
  function breakdown(a) {
    return `<p>Price · ${total(offer.action.amount)}. The buyer’s portion is ${total(a.buyerPrincipal)}
      and the seller’s portion is ${total(a.sellerPrincipal)}.</p>
      <p class="small">Fees kept · escrow ${total(a.keptEscrow)}, platform ${total(a.keptPlatform)},
      payment ${total(a.keptPayment)}, payout ${total(a.keptPayout)}. Review is included.</p>`;
  }

  function receipt(r) {
    return `<details><summary>Decision #${r.decision} executed</summary>
      <p>Simulated ledger receipt · ${date(r.at)} · Case #${r.case}</p>
      ${amounts(r.allocation)}${breakdown(r.allocation)}${parties()}
      <p class="small">Reference ${escape(r.reference)}</p><p class="small">Ledger ${escape(r.ledger)}</p>
      <p class="small">Operator ${escape(r.provider)}</p><p class="small">Space ${escape(space)}</p>
      <p class="small">Agreement ${escape(r.agreement)}</p></details>`;
  }

  function outcome() {
    if (phase === 'resolved') return ['Decision executed', summary(settlement.allocation)];
    return phase === 'refunded' ? ['Buyer refunded', 'All charges were reversed.'] :
      ['Payment released', 'See Agreement for the seller payout.'];
  }
  function status() {
    if (settlement) return outcome();
    if (pending) return ['Awaiting a receipt', pending.op === 'execute' ?
      'The posting is unconfirmed. Either owner can check the original instruction.' : 'Check the pending instruction in Agreement.'];
    if (!active) return [c ? 'Case withdrawn' : 'Need help with an order?',
      'Either owner can refer a funded order. Ordinary fulfillment pauses. One human decision is included.'];
    if (final) return ['Decision recorded', cancellation ?
      `${person(cancellation.actor)} requested a full refund (#${cancellation.seq}). The requester may withdraw it.
      The other owner can approve the refund or decline it while executing this decision.` :
      'Funds remain in escrow. Either owner can execute this decision. You can still agree on a full refund first.'];
    if (c.answer || page.now >= c.answerDue) return ['Ready for a decision', 'Only the named human arbitrator can decide.'];
    return ['Waiting for an answer', `The ${c.actor === buyer ? 'seller' : 'buyer'} can respond once.`];
  }

  function entry(item, name) {
    if (!item) return '';
    const event = page.records.get(item.seq);
    const actor = item.actor === provider.arbitrator ? 'Human arbitrator' : person(item.actor);
    return `<article class="entry"><h3>${name} #${item.seq}</h3>
      <small>${actor}${event ? ' · ' + date(event.at) : ''}</small>
      <p class="record">${escape(item.reason)}</p>${evidence.citations(item.evidence)}</article>`;
  }

  function panel() {
    const [title, note] = status();
    const choosing = active && cancellation && final && owner && !pending;
    const blocked = incomplete && !pending;
    const controls = actions.map(key => button('case', titles[key], key,
      key === 'decline' || key === 'retract' ? 'link' : 'primary')).join('');
    const ownRequest = cancellation?.actor === owner;
    const award = final && returns(final.sellerBps);
    return `<div class="deal"><h2>${title}</h2><p>${note}</p>${timing()}
      ${pending ? `<p class="small">Original reference ${escape(pending.reference)}</p>` : ''}
      ${active && final ? `<section class="submission"><h3>Decision #${final.seq} · ${percent(final.sellerBps)} to seller</h3>
        ${amounts(award)}${breakdown(award)}</section>` : ''}
      ${choosing ? `<p>Full refund · ${summary(returns(0))}</p>` : ''}
      ${blocked ? '<p role="alert">Some evidence could not be verified. Refresh to check the record.</p>' :
        `<div class="tools">${choosing ? button('deal', ownRequest ? 'Withdraw request' : 'Confirm full refund',
          ownRequest ? 'withdraw' : 'refund', 'link') : ''}${controls}</div>`}
      ${active && owner && !choosing && !pending ? '<p class="small">Both owners can still agree on a refund in Agreement.</p>' : ''}
      ${evidence.selected()}
      ${settlement ? button('tab', 'View receipts', 'Agreement', 'link') : ''}
      ${c && !c.retracted ? basis() : ''}
      ${c ? `<section class="section">${entry(c, c.retracted ? 'Withdrawn case' : 'Referral')}${entry(c.answer, 'Answer')}
        ${entry(final, 'Decision')}</section>` : ''}
      <details><summary>Review authority and costs</summary>${authority()}</details></div>`;
  }

  function command(key) {
    if (key === 'reconcile') return { op: key, space, target: pending.reference };
    const action = { op: key, space, agreement: offer.agreement };
    if (key === 'challenge') return { ...action, base: c?.seq || 0, delivery: delivery?.seq || 0 };
    action.case = c.seq;
    if (key === 'decide') return { ...action, answer: c.answer?.seq || 0 };
    if (key !== 'execute' && key !== 'decline') return action;
    const { buyerReturn, sellerReturn } = returns(final.sellerBps);
    return { ...action, op: 'execute', decision: final.seq, sellerBps: final.sellerBps,
      currency: offer.action.currency, buyer, seller, buyerReturn, sellerReturn,
      ...(key === 'decline' ? { decline: cancellation.seq } : {}) };
  }

  function editDraft() {
    const { key, action } = draft;
    const deciding = key === 'decide';
    promptFor(titles[key], `<p class="small">This draft stays here until you confirm.</p>
      ${deciding ? `<p>Use the approved terms, samples and delivery. Later requests cannot change those terms.</p>
        ${basis()}${timing()}
        <label>Seller share (%)<input name="share" inputmode="decimal" placeholder="0 to 100" required
          value="${share(action.sellerBps) ? decimal(action.sellerBps) : ''}"></label>` : ''}
      <label>Reason<textarea name="reason" rows="4" required maxlength="2048">
${escape(action.reason || '')}</textarea></label>${evidence.picker(action.evidence, required)}`, 'draft-case', 'Review details');
  }

  function review(data) {
    const { action } = draft;
    const text = data.get('reason');
    if (!reason(text)) problem('Give a reason in 1 to 2,048 UTF-8 bytes.');
    const refs = [...required, ...data.getAll('evidence').map(Number)];
    if (refs.length > 12 || !distinct(refs) || refs.some(n => !page.records.has(n) || page.records.get(n).op === 'request')) {
      problem('Choose up to 12 distinct shared entries, including any required ones.');
    }
    if (action.op === 'decide') {
      const value = minor(data.get('share'));
      if (!share(value)) problem('Enter a percentage from 0 to 100 with up to two decimal places.');
      action.sellerBps = value;
    }
    action.reason = text;
    action.evidence = refs;
    confirm();
  }

  function confirm() {
    const { key, action } = draft;
    const executing = action.op === 'execute' || key === 'reconcile';
    const bps = executing ? final.sellerBps : action.sellerBps;
    const a = share(bps) && returns(bps);
    let content = '<p class="small">Simulation only. No real funds will move.</p>';
    if (a) content += amounts(a);
    if (key === 'challenge') content += basis() + authority();
    else content += `<p>Case #${c.seq}${executing ? ' · Decision #' + final.seq : ''}</p>`;
    if (key === 'reconcile') content += `<p>Original reference ${escape(pending.reference)}</p>`;
    if (key === 'decide') content += `<p>${action.answer ? 'Answer #' + action.answer + ' included.' :
      'The answer window has passed. No answer was recorded. Silence implies neither fault nor consent.'}</p>${basis()}`;
    if (executing) content += `<p class="record">${escape(final.reason)}</p>${parties()}`;
    if (a) content += `<p>Seller share · ${percent(bps)}</p>${breakdown(a)}`;
    if (action.reason) content += `<h3>Your reason</h3><p class="record">${escape(action.reason)}</p>
      ${evidence.citations(action.evidence)}${button('case-edit', 'Edit draft', '', 'link')}`;
    if (action.decline) content += `<p>Full refund instead · ${summary(returns(0))}</p>
      ${check(`I decline refund request #${action.decline} from the ${person(cancellation.actor).toLowerCase()}.`)}`;
    const consent = {
      challenge: 'I refer this entire space for human review. Ordinary delivery and payment will pause.',
      retract: 'I withdraw this case. Earlier pauses and any refund request remain in place.',
      answer: 'I share my only answer with the other owner and the arbitrator.',
      decide: 'I record the only decision. Either owner may execute it separately.',
      reconcile: 'Check the original instruction. If absent, the ledger may receive that same instruction again.',
    }[key] || `Execute decision #${final?.seq}.`;
    promptFor(titles[key], content + check(consent + (a ? ' ' + summary(a) : '')), 'confirm-case', titles[key]);
  }

  function begin(key) {
    if (!actions.includes(key) || (incomplete && !pending)) problem('Refresh and verify this decision first.');
    draft = { key, action: command(key) };
    return written.includes(key) ? editDraft() : confirm();
  }

  async function submitForm(form, data) {
    if (!draft || !actions.includes(draft.key)) problem('Review the current case first.');
    if (form === 'draft-case') return review(data);
    await commit(draft.action);
  }

  function eventDetails(op, data) {
    const label = { challenge: 'Opened case', retract: 'Withdrew case', answer: 'Answered case',
      decide: 'Recorded decision', execute: 'Authorized execution' }[op];
    return `<strong>${label}</strong>
      ${data.case ? `<p>Case #${data.case}</p>` : ''}
      ${data.delivery ? `<p>Delivery #${data.delivery}</p>` : ''}
      ${data.answerDue ? `<p>Answer window ends ${date(data.answerDue)}</p>` : ''}
      ${op === 'decide' ? `<p>${data.answer ? 'Answer #' + data.answer : 'No answer at decision time'}</p>` : ''}
      ${data.decline ? `<p>Declined refund request #${data.decline}</p>` : ''}
      ${data.decision ? `<p>Decision #${data.decision}</p>${amounts(data)}` : ''}
      ${share(data.sellerBps) ? `<p>Seller share · ${percent(data.sellerBps)}</p>` : ''}
      ${data.reason ? `<p class="record">${escape(data.reason)}</p>` : ''}${evidence.citations(data.evidence)}`;
  }

  return {
    visible: phase === 'funded' || Boolean(c), active, panel, receipt, outcome, authority,
    handles: op => op === 'reconcile' ? pending?.op === 'execute' : Object.hasOwn(titles, op),
    cite: actions.some(key => written.includes(key)) ? evidence.cite : undefined,
    limit: 12 - required.length, eventDetails, begin, editDraft, submitForm,
    clearDraft: () => { draft = undefined; },
    message: () => pending ? 'Instruction recorded. The ledger outcome is still unconfirmed.' : 'Recorded. ' + status()[0] + '.',
  };
}
