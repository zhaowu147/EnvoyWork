// Optional UI for a single simulated agreement. The host owns signing and receipt recovery.
import { agreementBytes, digest, quote, tariff } from '/protocol/client.mjs';
import { capacity, evidenceTools, pinReferences } from './current.mjs';
import { offlineCopy } from './receipts.mjs';

const hexId = /^[a-f0-9]{32}$/;
const isSeq = n => Number.isSafeInteger(n) && n > 0;
const textBytes = text => new TextEncoder().encode(text).length;
const unique = items => new Set(items).size === items.length;
const fields = ['amount', 'currency', 'plan', 'escrowBps', 'platformBps', 'payment', 'payout'];
const labels = {
  offer: 'Share proposal', approve: 'Approve terms', fund: 'Fund escrow', deliver: 'Submit delivery',
  accept: 'Accept delivery', release: 'Release payment', pause: 'Pause payment',
  resume: 'Remove my pause', cancel: 'Request full refund', withdraw: 'Withdraw request',
  refund: 'Confirm full refund', reconcile: 'Check pending instruction',
};
const agreementActions = Object.keys(labels);
const financial = ['fund', 'release', 'refund'];

function requireMatch(condition) {
  if (!condition) throw Object.assign(new Error(), { code: 'INVALID' });
}

function sameTotals(actual, expected) {
  return actual && Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => actual[key] === value);
}

function verifyReceipt(receipt, op, deal, provider) {
  const { offer, space, buyer, seller, ledger, accepted } = deal;
  requireMatch(receipt.op === op && receipt.provider === provider.provider &&
    receipt.ledger === ledger && receipt.space === space && receipt.agreement === offer.agreement &&
    receipt.buyer === buyer && receipt.seller === seller && hexId.test(receipt.reference) &&
    receipt.delivery === (op === 'release' ? accepted :
      ['execute', 'deposit'].includes(op) ? deal.dispute.delivery : null) && isSeq(receipt.at) &&
    fields.every(key => receipt[key] === offer.action[key]) && sameTotals(receipt.quote, offer.quote));
}

async function verifyDeal(deal, provider, page, extension) {
  const { buyer, seller, ledger, phase, offer, approved, delivery, accepted, pending,
    funding, settlement, cancellation, paused } = deal;
  const owners = [buyer, seller];
  requireMatch(deal.space === page.space && ledger === provider.ledger &&
    buyer === (page.role === 'buyer' ? page.creator : page.peer) &&
    seller === (page.role === 'seller' ? page.creator : page.peer) &&
    (['negotiation', 'funded', 'released', 'refunded'].includes(phase) || (extension && phase === 'resolved')) &&
    [approved, paused].every(a => Array.isArray(a) && unique(a) && a.every(owner => owners.includes(owner))));
  if (offer) {
    const { action, seq, agreement } = offer;
    requireMatch(action.op === 'offer' && action.space === page.space && owners.includes(offer.actor) &&
      isSeq(seq) && sameTotals(offer.quote, quote(action)));
    const bytes = agreementBytes({ provider: provider.provider, ledger, buyer, seller, seq, action,
      ...(provider.rules === 'trade-3.5' ? { rules: provider.rules } : {}),
      ...(extension ? { arbitrator: provider.arbitrator } : {}) });
    requireMatch(agreement === await digest(bytes));
  } else requireMatch(phase === 'negotiation' && approved.length === 0 && !pending);
  if (phase === 'negotiation') requireMatch(!funding && !delivery && !paused.length && !cancellation);
  else {
    requireMatch(offer && funding && approved.length === 2);
    verifyReceipt(funding, 'fund', deal, provider);
  }
  if (delivery) requireMatch(delivery.actor === seller && isSeq(delivery.seq) && typeof delivery.note === 'string'
    && Array.isArray(delivery.files) && delivery.files.length <= 12 && unique(delivery.files.map(f => f.file)));
  if (accepted !== null) requireMatch(delivery && accepted === delivery.seq);
  if (cancellation) requireMatch(isSeq(cancellation.seq) && owners.includes(cancellation.actor));
  if (pending) {
    requireMatch(hexId.test(pending.reference) && isSeq(pending.seq) &&
      (financial.includes(pending.op) || (extension && ['execute', 'deposit'].includes(pending.op))) &&
      approved.length === 2 && phase === (pending.op === 'fund' ? 'negotiation' : 'funded'));
    if (pending.op === 'release') requireMatch(accepted && !paused.length && !cancellation);
    if (pending.op === 'refund') requireMatch(cancellation);
  }
  if (['released', 'refunded', 'resolved'].includes(phase)) {
    requireMatch(settlement && !pending && (phase !== 'released' || accepted));
    verifyReceipt(settlement, { released: 'release', refunded: 'refund', resolved: 'execute' }[phase], deal, provider);
  } else requireMatch(!settlement);
  if (extension) extension.verifyCase(deal, provider, { requireMatch, verifyReceipt, sameTotals });
  else requireMatch(!Object.hasOwn(deal, 'dispute'));
}

// Parse the displayed decimal representation without floating-point rounding.
function minor(text) {
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return NaN;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}
const decimal = value => Math.floor(value / 100) + '.' + String(value % 100).padStart(2, '0');
const money = (currency, value) => currency + ' ' + decimal(value).replace(/\B(?=(\d{3})+\.)/g, ',');
const percent = value => decimal(value).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1') + '%';

function breakdown(action) {
  const q = quote(action);
  const cash = n => money(action.currency, n);
  const row = (name, buyer, seller) => `<tr><th scope="row">${name} <small>${decimal(buyer + seller)}</small></th>
    <td>${decimal(buyer)}</td><td>${decimal(seller)}</td></tr>`;
  return `<div class="costs">
    <div class="between"><h3>Price</h3><strong>${cash(action.amount)}</strong></div>
    <table><caption>Fees in ${action.currency}</caption><thead><tr><th scope="col">Charge</th>
      <th scope="col">Buyer</th><th scope="col">Seller</th></tr></thead><tbody>
    ${row('Escrow', q.buyerEscrow, q.escrowFee - q.buyerEscrow)}
    ${row('Platform', q.buyerPlatform, q.platformFee - q.buyerPlatform)}
    ${row('Payment', q.paymentFee, 0)}
    ${row('Payout', 0, q.payoutFee)}
    </tbody></table>
    <div class="between"><strong>Buyer pays</strong><strong>${cash(q.buyerTotal)}</strong></div>
    <div class="between"><strong>Seller receives</strong><strong>${cash(q.sellerNet)}</strong></div>
    <p class="small">${action.plan === 'standard' ? 'Standard escrow at ' + percent(tariff.standardBps) : 'Flat escrow at ' + cash(tariff.flat)}
      · ${action.payment === 'card' ? 'Card payment, ' + percent(tariff.cardBps) : 'Bank payment, free'}
      · ${action.payout === 'fast' ? 'Fast payout, ' + percent(tariff.fastBps) : 'Bank payout, free'}.</p>
    <p class="small">The buyer covers ${percent(action.escrowBps)} of escrow and ${percent(action.platformBps)} of the platform fee.
      Total fees are ${cash(q.escrowFee + q.platformFee + q.paymentFee + q.payoutFee)}.</p>
  </div>`;
}

function comparison(input) {
  if (!input.amount || !['USD', 'EUR', 'CNY'].includes(input.currency)) return '';
  const plans = ['standard', 'flat'].map(plan => {
    try {
      const { buyerTotal, sellerNet } = quote({ ...input, plan });
      const fees = buyerTotal - sellerNet;
      return [decimal(buyerTotal), decimal(sellerNet), decimal(fees), percent(Math.round(fees * 10000 / input.amount))];
    } catch {
      return null;
    }
  });
  const rows = ['Buyer pays', 'Seller gets', 'Fees', 'Of price'];
  const heading = (name, value) => `<th scope="col">${name}${input.plan === value ? '<small>Selected</small>' : ''}</th>`;
  return `<div class="costs plans"><table><caption>Compare plans · ${input.currency}</caption>
    <thead><tr><th scope="col">Plan</th>${heading('Standard', 'standard')}${heading('Flat', 'flat')}</tr></thead>
    <tbody>${rows.map((row, i) => `<tr><th scope="row">${row}</th>${plans.map(values =>
      values ? `<td>${values[i]}</td>` : i ? '' : '<td rowspan="4">Unavailable</td>').join('')}</tr>`).join('')}</tbody></table>
    ${plans.includes(null) ? '<small>Check the price and split. The seller must receive a positive amount. Your choice stays unchanged.</small>' : ''}
    </div>`;
}

function permitted(deal, owner) {
  if (!owner) return [];
  const { phase, pending, offer, approved, delivery, accepted, cancellation, paused } = deal;
  if (pending) return financial.includes(pending.op) ? ['reconcile'] : [];
  const buyer = owner === deal.buyer;
  if (phase === 'negotiation') {
    const actions = [];
    if (offer && !approved.includes(owner)) actions.push('approve');
    if (buyer && approved.length === 2) actions.push('fund');
    return [...actions, 'offer'];
  }
  if (phase !== 'funded') return [];
  const actions = [];
  const activeCase = deal.dispute && !deal.dispute.retracted;
  if (!activeCase && !paused.length && !cancellation) {
    if (buyer && delivery) actions.push(accepted ? 'release' : 'accept');
    if (!buyer && !accepted) actions.push('deliver');
  }
  if (!activeCase) actions.push(paused.includes(owner) ? 'resume' : 'pause');
  if (cancellation) actions.push(cancellation.actor === owner ? 'withdraw' : 'refund');
  else actions.push('cancel');
  return actions;
}

export async function openDeal({ provider, page, owner, arbitrating, read, write, selected, ui }) {
  const { button, check, promptFor, escape, address, date, problem } = ui;
  const load = () => read({ op: 'deal', space: page.space });
  const deal = await load();
  const modern = provider.rules === 'trade-3.5';
  const extension = modern ? await import('./decision.mjs') :
    provider.rules === 'trade-3.3' ? await import('./dispute.mjs') : null;
  await verifyDeal(deal, provider, page, extension);
  if (modern) await pinReferences(page, deal, read, selected);
  const { buyer, seller, phase, offer, approved, delivery, accepted, funding, settlement,
    cancellation, paused, pending } = deal;
  const finished = ['released', 'refunded', 'resolved'].includes(phase);
  const person = who => who === buyer ? 'Buyer' : 'Seller';
  const fundedAt = page.events.find(e => e.op === 'settled' && e.data.op === 'fund')?.seq;
  const revisions = page.events.filter(e => e.op === 'put');
  const fileIndex = new Map(revisions.map(e => [e.data.file + ':' + e.data.version, e]));
  const revision = f => fileIndex.get(f.file + ':' + f.version);
  const isCovered = e => e.data.phase === 'funded' && (modern ? Boolean(funding) : Boolean(fundedAt && e.seq > fundedAt));
  const verifiedRevisions = (files, covered) => files.every(f => {
    const event = revision(f);
    return event && event.data.digest === f.digest && isCovered(event) === covered &&
      (!modern || (event.seq < (covered ? delivery.seq : offer.seq) &&
        event.data.phase === (covered ? 'funded' : 'negotiation')));
  });
  const incomplete = (modern ? page.unverified || !extension.matchReferences(page, deal) : page.next) ||
    (offer && !verifiedRevisions(offer.action.files, false)) ||
    (delivery && !verifiedRevisions(delivery.files, true));
  const actions = permitted(deal, page.state === 'open' ? owner : null).filter(op => {
    if (op === 'fund' && modern && !page.capacity.canFund) return false;
    if (!incomplete || op === 'reconcile') return true;
    return modern && ['pause', 'cancel', 'withdraw', 'refund'].includes(op);
  });
  const role = who => `<p class="small">${person(who)}${address(who)}</p>`;
  const parties = () => `<div class="parties">${role(buyer)}${role(seller)}</div>`;
  const total = amount => money(offer.action.currency, amount);
  const cases = extension?.openCase({ deal, provider, page, owner, arbitrating, incomplete, commit,
    evidence: evidenceTools(page, provider, selected, ui),
    ui: { ...ui, minor, decimal, percent, person, parties, total, attachments } });
  let unsent;

  function attachments(files) {
    return files.map(f => {
      const item = revision(f);
      if (item && item.data.digest !== f.digest) return '<p>File digest mismatch. Refresh to check the record.</p>';
      return `<div class="file-ref"><strong>${item ? escape(item.data.name) : 'File'} · version ${f.version}</strong>
        ${item ? button('download', 'Download version ' + f.version, item.seq, 'link') :
          `<p class="small">${modern ? 'Refresh to verify the original file.' : 'Load newer events for the original file.'}</p>`}
        <details><summary>File reference</summary>
        <p class="small">File ${escape(f.file)}</p><p class="small">SHA-256 ${escape(f.digest)}</p></details></div>`;
    }).join('');
  }

  function proposal(action) {
    return `${action.terms ? `<p class="record">${escape(action.terms)}</p>` : ''}
      ${attachments(action.files)}${breakdown(action)}`;
  }

  function submission(item) {
    return `<div class="submission"><h3>Delivery #${item.seq}</h3>
      ${item.note ? `<p class="record">${escape(item.note)}</p>` : ''}${attachments(item.files)}</div>`;
  }

  function receipt(r) {
    if (r.op === 'deposit' || r.allocation) return cases.receipt(r);
    const title = { fund: 'Escrow funded', release: 'Payment released', refund: 'Buyer refunded' }[r.op];
    const amount = r.op === 'release' ? r.quote.sellerNet : r.quote.buyerTotal;
    return `<details><summary>${title} · ${money(r.currency, amount)}</summary>
      <p>Simulated ledger receipt · ${date(r.at)}</p>
      <p class="small">Reference ${escape(r.reference)}</p><p class="small">Ledger ${escape(r.ledger)}</p>
      <p class="small">Operator ${escape(r.provider)}</p><p class="small">Space ${escape(r.space)}</p>
      <p class="small">Agreement ${escape(r.agreement)}</p>
      ${r.delivery ? `<p>Accepted delivery #${r.delivery}</p>` : ''}
      ${r.op === 'refund' ? '<p>The full buyer total was returned. All fees were reversed.</p>' : ''}
      ${parties()}${breakdown(r)}</details>`;
  }

  function status() {
    if (pending) return ['Awaiting a receipt', `The ${{ fund: 'funding', release: 'release', refund: 'refund',
      deposit: 'advance', execute: 'settlement' }[pending.op]}
      instruction is recorded. Its outcome is unknown. Check the original reference before continuing.`];
    if (phase === 'released') return ['Payment released', `The seller received ${total(offer.quote.sellerNet)} for delivery #${accepted}.`];
    if (settlement?.allocation) return cases.outcome();
    if (phase === 'refunded') return ['Buyer refunded', `The buyer received ${total(offer.quote.buyerTotal)} back, including all fees.`];
    if (page.state === 'closed') return ['Negotiation ended', 'The space closed without funding.'];
    if (cancellation && deal.dispute?.deposits?.length) return ['Refund requested',
      `${person(cancellation.actor)} requested a full refund including advances. ${cases.refundText()} Only the other owner can confirm.`];
    if (cancellation) return ['Refund requested', `${person(cancellation.actor)} requested a full refund of ${total(offer.quote.buyerTotal)}.
      Only the other owner can confirm. Release stays blocked until withdrawal or refund.`];
    if (cases?.active) return ['Case open', 'Ordinary delivery and payment are on hold. See Case for the next step.'];
    if (paused.length) return ['Payment paused', 'Each owner must remove their own pause. Silence never settles a payment.'];
    if (phase === 'funded') {
      if (accepted) return ['Delivery accepted', `The buyer accepted delivery #${accepted}. Release requires a separate decision.`];
      if (delivery) return ['Review the delivery', 'The buyer can accept this version. The seller can still submit a correction.'];
      return ['Escrow funded', 'The seller can now submit a delivery. Upload any new files in Files first.'];
    }
    if (!offer) return ['Discuss the terms', 'Start with your own words, an existing file or both. Neither side pays during negotiation.'];
    if (modern && approved.length === 2 && !page.capacity.canFund) {
      return ['Funding unavailable', 'Both owners approved. Refresh to check whether the operator can reserve enough room.'];
    }
    if (approved.length === 2) return ['Ready for escrow', 'Both owners approved this version. Coverage starts only after the ledger confirms funding.'];
    return ['Proposal for review', 'Both owners must approve the same version. Changes require fresh approval from each owner.'];
  }

  function controls() {
    if (!owner || page.state !== 'open') return '<p class="small">Read-only agreement record.</p>';
    if (finished) return '<p class="small">This outcome is final. Start a new invitation for another agreement.</p>';
    if (incomplete && !pending && !modern) return '<p>Refresh and load the rest of the history to verify all file versions.</p>';
    const main = actions.filter(op => !['cancel', 'pause', 'resume'].includes(op));
    const other = actions.filter(op => !main.includes(op));
    const label = op => {
      if (op === 'offer') return offer ? 'Revise proposal' : 'New proposal';
      if (op === 'deliver' && delivery) return 'Submit correction';
      return labels[op];
    };
    return `${incomplete && modern ? '<p role="alert">Some entries could not be verified. Refresh before accepting a delivery or making a decision.</p>' : ''}
      <div class="tools">${main.map((op, i) => button('deal', label(op), op,
      i === 0 && !(op === 'offer' && offer) ? 'primary' : 'link')).join('')}</div>
      ${modern && !cases?.active && other.length ? `<div class="tools">${other.map(op => button('deal', labels[op], op, 'link')).join('')}</div>` :
        other.length ? `<details><summary>${cases?.active ? 'Refund options' : 'Pause and refund options'}</summary>
      <p>Messages remain available. A refund requires both owners, even during a pause.</p>
      <div class="tools">${other.map(op => button('deal', labels[op], op, 'link')).join('')}</div></details>` : ''}`;
  }

  function headroom() {
    if (!modern || finished) return '';
    const message = page.capacity.canFund ? 'Funding reserves one seller upload up to 1 MiB. Extra versions depend on space.' :
      'Not enough room to guarantee a seller upload. Funding is unavailable.';
    return `${!funding && !pending ? `<p class="small">${message}</p>` : ''}${capacity(page)}`;
  }

  function panel() {
    const [title, note] = status();
    const voters = [buyer, seller].map(who => `${person(who)} ${approved.includes(who) ? 'approved' : 'has not approved'}`);
    return `<div class="deal">
      <h2>${title}</h2><p>${note}</p>
      ${pending ? `<p class="small">Instruction #${pending.seq} · ${pending.reference}</p>` : ''}
      ${paused.length && !finished ? `<p>Paused by ${paused.map(person).join(' and ')}</p>` : ''}
      ${offer ? `<p class="small">Proposal #${offer.seq} · ${voters.join(' · ')}</p>` : ''}
      ${controls()}
      ${cases?.active ? button('tab', 'View case', 'Case', 'link') : ''}
      ${owner && ui.backupReminder() && !finished && offer && !approved.includes(owner) ?
        `<aside id="backup-reminder"><p class="small">This browser holds your trade key. A backup lets you return from another device.</p>
        <div class="tools">${button('backup', 'Save a private backup', '', 'link')}${button('skip-backup', 'Skip reminder')}</div></aside>` : ''}
      ${finished ? `<div class="tools">${button('receipts', 'Save receipt copy', '', 'link')}</div>
        <p class="small">Private simulation copy. No independent authentication or live status.</p>` : headroom()}
      ${delivery ? submission(delivery) : ''}
      ${offer ? `<section class="section"><h3>Proposal #${offer.seq} from the ${person(offer.actor).toLowerCase()}</h3>
        ${proposal(offer.action)}
        <details><summary>Parties and agreement ID</summary>${parties()}${address(offer.agreement)}
          ${cases?.authority() || ''}</details></section>` : ''}
      ${funding ? `<section><h3>Escrow receipts</h3>${receipt(funding)}${settlement ? receipt(settlement) : ''}
        ${!pending && !settlement ? button('receipts', 'Save receipt copy', '', 'link') : ''}</section>` : ''}
    </div>`;
  }

  // References come exclusively from history. Names never identify a revision.
  function chooseFiles(op, selected) {
    const available = revisions.filter(e => isCovered(e) === (op === 'deliver'));
    if (!available.length) return '<p class="small">Upload files in Files first if you want to include one.</p>';
    return `<details ${selected.length ? 'open' : ''}><summary>Include file versions</summary>
      <small>Choose up to 12 files, one version of each. ${op === 'deliver' ?
        'Only versions added after funding qualify.' : 'These files remain negotiation material.'}</small>
      ${available.map(({ data: f, seq }) => `<label class="check"><input type="checkbox" name="revision"
        value="${seq}" ${selected.some(item => item.file === f.file && item.version === f.version) ? 'checked' : ''}>
        <span>${escape(f.name)} · version ${f.version} · #${seq}</span></label>`).join('')}</details>`;
  }

  function select(name, title, choices, selected) {
    return `<label class="choice">${title}<select name="${name}">
      ${Object.entries(choices).map(([key, text]) =>
        `<option value="${key}" ${key === selected ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`;
  }

  function pricing(initial) {
    const share = (name, title) => `<label>${title}<input name="${name}" inputmode="decimal" required
      value="${decimal(initial[name] ?? 5000)}"></label>`;
    return `<div class="pair">
      <label>Price<input name="price" inputmode="decimal" placeholder="0.00" required
        value="${initial.amount ? decimal(initial.amount) : ''}"></label>
      ${select('currency', 'Currency', { USD: 'USD', EUR: 'EUR', CNY: 'CNY' }, initial.currency)}</div>
      ${select('plan', 'Escrow fee', { standard: 'Standard · ' + percent(tariff.standardBps), flat: 'Flat · ' + decimal(tariff.flat) }, initial.plan)}
      <details><summary>Fee split and payment options</summary>
        <p class="small">The platform charges ${decimal(tariff.platform)} once. Set the buyer’s share of each fee from 0 to 100%.
          The seller pays the rest. Both default to half.</p>
        <div class="pair">${share('escrowBps', 'Escrow share (%)')}${share('platformBps', 'Platform share (%)')}</div>
        <div class="pair">${select('payment', 'Buyer pays by', { bank: 'Bank · free', card: 'Card · ' + percent(tariff.cardBps) }, initial.payment)}
        ${select('payout', 'Seller receives by', { bank: 'Bank · free', fast: 'Fast · ' + percent(tariff.fastBps) }, initial.payout)}</div>
      </details><div id="comparison">${comparison(initial)}</div>`;
  }

  function prices(data) {
    return { amount: minor(data.get('price')), currency: data.get('currency'), plan: data.get('plan'),
      payment: data.get('payment'), payout: data.get('payout'), escrowBps: minor(data.get('escrowBps')),
      platformBps: minor(data.get('platformBps')) };
  }

  function updateComparison(form) {
    form.querySelector('#comparison').innerHTML = comparison(prices(new FormData(form)));
  }

  function edit(op, initial) {
    const proposing = op === 'offer';
    const field = proposing ? 'terms' : 'note';
    promptFor(proposing ? 'Propose terms' : 'Prepare delivery', `<p class="small">Simulation only.
      Add text or choose a file. This draft stays on this device until you confirm.</p>
      <label>${proposing ? 'Terms' : 'Delivery note'}<textarea name="${field}" rows="3" maxlength="8192">
${escape(initial[field] || '')}</textarea></label>
      ${chooseFiles(op, initial.files || [])}${proposing ? pricing(initial) : ''}`,
    'draft-' + op, proposing ? 'Review proposal' : 'Review delivery');
  }

  function draft(op, data) {
    const files = data.getAll('revision').map(seq => {
      const event = revisions.find(e => e.seq === Number(seq));
      requireMatch(event && isCovered(event) === (op === 'deliver'));
      const { file, version, digest } = event.data;
      return { file, version, digest };
    });
    if (files.length > 12 || !unique(files.map(f => f.file))) problem('Choose at most 12 files and only one version of each.');
    const proposing = op === 'offer';
    const body = data.get(proposing ? 'terms' : 'note');
    if ((!body.trim() && !files.length) || textBytes(body) > 8192) {
      problem('Include a file or some text. Text must fit in 8,192 UTF-8 bytes.');
    }
    const action = { op, space: page.space, files };
    if (!proposing) return { ...action, agreement: offer.agreement, base: delivery?.seq || 0, note: body };
    Object.assign(action, { base: offer?.seq || 0, terms: body, ...prices(data) });
    try { quote(action); } catch {
      problem('Enter a price up to 10,000,000.00 and shares from 0 to 100, with at most two decimal places. The seller must receive a positive amount.');
    }
    return action;
  }

  function command(op) {
    const action = { op, space: page.space };
    if (op === 'reconcile') return { ...action, target: pending.reference };
    action.agreement = offer.agreement;
    if (op === 'accept' || op === 'release') action.delivery = delivery.seq;
    if (op === 'withdraw' || op === 'refund') action.request = cancellation.seq;
    if (financial.includes(op)) {
      action.amount = op === 'release' ? offer.quote.sellerNet : offer.quote.buyerTotal;
      action.currency = offer.action.currency;
      action.payee = op === 'refund' ? buyer : seller;
    }
    return action;
  }

  function confirm(action) {
    const { op } = action;
    const target = op === 'reconcile' ? pending.op : op;
    const moneyAction = financial.includes(target);
    const sum = moneyAction ? total(target === 'release' ? offer.quote.sellerNet : offer.quote.buyerTotal) : '';
    const returnBoth = (target === 'refund' || op === 'cancel') && deal.dispute?.deposits?.length;
    const consequence = {
      offer: 'This shares a new version and clears prior approvals. Each owner must approve separately.',
      approve: 'I approve this exact proposal and fee split. Funding is a separate decision.',
      fund: `I authorize ${sum} in simulated escrow for this seller. The terms will be locked.`,
      deliver: 'I submit this delivery for review. It replaces any unaccepted delivery.',
      accept: 'I accept this delivery and lock its version. No funds will be released yet.',
      release: `I authorize the final payout of ${sum} to the seller for delivery #${action.delivery}. This ends the exchange.`,
      pause: 'I am pausing delivery, acceptance and payment until I lift my pause.',
      resume: 'I am removing only my pause. Other holds still apply.',
      cancel: 'I request a full refund to the buyer. The other owner must agree.',
      withdraw: 'I withdraw this refund request. Other holds still apply.',
      refund: returnBoth ? `I agree to reverse all fees. ${cases.refundText()}` :
        `I agree to refund ${sum} to the buyer and reverse every fee. This ends the exchange.`,
      reconcile: 'Check the original instruction. If absent, the ledger may receive that same authorized instruction again.',
    }[op];
    const draftAction = op === 'offer' || op === 'deliver';
    const useTerms = moneyAction || op === 'approve';
    let content = '<p class="small">Simulation only. No real funds will move.</p>';
    if (returnBoth) content += cases.refundPreview();
    else if (moneyAction) {
      const verb = { fund: 'Hold in escrow', release: 'Pay the seller', refund: 'Return to the buyer' }[target];
      content += `<div class="decision-amount"><span>${verb}</span> <strong>${sum}</strong></div>
        ${role(target === 'refund' ? buyer : seller)}`;
    }
    if (op === 'reconcile') content += `<p class="small">Pending reference ${pending.reference}</p>`;
    if (op === 'offer') content += proposal(action) + parties();
    else if (op === 'deliver') content += `<p class="record">${escape(action.note)}</p>${attachments(action.files)}`;
    if (op !== 'offer') content += `<p class="small">Proposal #${offer.seq}${address(offer.agreement)}</p>`;
    if (op === 'accept' || target === 'release') content += submission(delivery);
    if (op === 'cancel' || target === 'refund' || op === 'withdraw') {
      if (!returnBoth) content += `<p>Full refund · ${total(offer.quote.buyerTotal)} including fees.</p>`;
      if (cancellation) content += `<p>Request #${cancellation.seq} from the ${person(cancellation.actor).toLowerCase()}.</p>`;
    }
    if (returnBoth) content += parties() + `<details><summary>Original order and fees</summary>${proposal(offer.action)}</details>`;
    else if (useTerms) content += proposal(offer.action) + parties();
    if (op === 'approve' && cases) content += cases.authority();
    if (op === 'approve' || op === 'offer') content += comparison(op === 'offer' ? action : offer.action) + headroom();
    if (op === 'fund') content += headroom();
    if (draftAction) content += button('edit-deal', 'Edit draft', '', 'link');
    unsent = action;
    promptFor(op === 'offer' ? 'Review proposal' : labels[op], content + check(consequence),
      'confirm-deal', labels[op]);
  }

  function begin(op) {
    if (!actions.includes(op)) problem('Refresh and check current permissions first.');
    if (op === 'offer') return edit(op, offer?.action || {});
    if (op === 'deliver') return edit(op, {});
    confirm(command(op));
  }

  async function submitForm(form, data) {
    if (form.startsWith('draft-')) return confirm(draft(form.slice(6), data));
    const action = unsent;
    requireMatch(form === 'confirm-deal' && action && actions.includes(action.op));
    await commit(action);
  }

  // Invalidate a stale money decision both before signing and on a definitive
  // refusal after signing. A lost response stays in the host's receipt queue.
  async function commit(action) {
    const transfer = [...financial, 'deposit', 'execute', 'reconcile'].includes(action.op);
    let current;
    try {
      current = await load();
      await verifyDeal(current, provider, page, extension);
    } catch (error) {
      if (transfer) return ui.changedDecision(false);
      throw error;
    }
    if (JSON.stringify(current) !== JSON.stringify(deal)) {
      if (transfer) return ui.changedDecision(true);
      problem('The agreement changed. Cancel, refresh and review the latest version before deciding.');
    }
    try {
      await write(action);
    } catch (error) {
      if (transfer && error.code === 'CONFLICT') return ui.changedDecision(true);
      throw error;
    }
  }

  function eventDetails({ op, data, seq }) {
    if (op === 'settled') return receipt(data);
    if (cases?.handles(op) && op !== 'reconcile') return cases.eventDetails(op, data);
    if (!agreementActions.includes(op)) requireMatch(false);
    const historyLabels = {
      offer: 'Proposed terms', approve: 'Approved terms', fund: 'Authorized funding',
      accept: 'Accepted delivery', release: 'Authorized release', pause: 'Paused payment',
      resume: 'Removed own pause', cancel: 'Requested a full refund', withdraw: 'Withdrew refund request',
      refund: 'Authorized refund', reconcile: 'Requested a ledger check',
    };
    const title = `<strong>${historyLabels[op]}</strong>`;
    if (op === 'offer') return title + proposal(data) + address(data.agreement);
    if (op === 'deliver') return submission({ ...data, seq }) + address(data.agreement);
    return `${title}${data.amount ? `<p>${money(data.currency, data.amount)}${address(data.payee)}</p>` : ''}
      ${data.delivery ? `<p>Delivery #${data.delivery}</p>` : ''}
      ${data.request ? `<p>Refund request #${data.request}</p>` : ''}
      ${data.agreement ? address(data.agreement) : ''}
      ${data.reference || data.target ? `<p class="small">Reference ${escape(data.reference || data.target)}</p>` : ''}`;
  }

  function message(op) {
    if (cases?.handles(op)) return cases.message(op);
    if (!agreementActions.includes(op)) return '';
    if (pending) return 'Instruction recorded. The ledger outcome is still unconfirmed.';
    if (financial.includes(op) || op === 'reconcile') {
      return funding ? status().join('. ') : 'Check the latest escrow status before continuing.';
    }
    return {
      offer: 'Proposal shared. Both owners must approve this version.',
      approve: 'Your approval was recorded.', deliver: 'Delivery submitted for review.',
      accept: 'Delivery accepted. Payment still requires a separate release.',
      pause: 'Your pause was recorded.', resume: 'Your pause was removed.',
      cancel: 'Refund requested. Release is blocked.', withdraw: 'Refund request withdrawn.',
    }[op];
  }

  return {
    panel, eventDetails, message, begin, submitForm, cases, updateComparison, posting: Boolean(extension && pending),
    async saveCopy() {
      const { bytes, hash } = await offlineCopy(deal, provider.rules);
      ui.save(bytes, 'trade-receipts.json');
      promptFor('Receipt copy', `<p>Private simulation copy. No independent institution authentication or live status.</p>
        <p>Keep this SHA-256 digest separately to check the file later.${address(hash)}</p>`);
    },
    editDraft: () => edit(unsent.op, unsent),
    clearDraft: () => { unsent = undefined; cases?.clearDraft(); },
    canClose: phase !== 'funded' && !pending,
    finished,
    fileLabel: e => isCovered(e) ? 'After funding' : 'Negotiation material',
    fileAdvice: page.capacity?.reserved ? 'The seller’s first direct upload uses the reservation. Submitting the delivery is a separate step.' :
      funding ? 'Only versions uploaded after funding can be delivered.' :
      'Negotiation material only. Up to 4 MiB total, including earlier versions.',
    summary: status()[0],
  };
}
