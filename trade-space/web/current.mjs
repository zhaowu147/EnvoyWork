// Keep a contiguous history window separate from exact records fetched for this decision.
const sorted = events => [...events].sort((a, b) => a.seq - b.seq);
const byNumber = events => new Map(events.map(event => [event.seq, event]));
const revision = item => item.file + ':' + item.version + ':' + item.digest;
const valid = condition => {
  if (!condition) throw Object.assign(new Error(), { code: 'INVALID' });
};

export async function readPage({ read, target, previous, after, older, modern, waiting }) {
  if (!modern || waiting) {
    const page = await read({ op: 'history', space: target, after });
    valid(page.space === target);
    if (after) page.events = previous.events.concat(page.events);
    if (!modern || !page.peer) return page;
  }
  const before = older ? previous.next : 0;
  let page;
  try {
    page = await read({ op: 'recent', space: target, before });
  } catch (error) {
    // A direct link carries no admission state. Waiting invitations use history.
    if (before || !['DENIED', 'CONFLICT'].includes(error.code)) throw error;
    const invitation = await read({ op: 'history', space: target, after: 0 });
    if (invitation.peer || invitation.space !== target) throw error;
    return invitation;
  }
  valid(page.space === target && page.peer && Number.isSafeInteger(page.now) && page.now > 0 &&
    page.events.length <= 20 && (page.next === null || page.next === page.events[0]?.seq));
  const cap = page.capacity;
  valid(typeof cap?.canFund === 'boolean' && typeof cap.reserved === 'boolean' &&
    [cap.eventsLeft, cap.spaceBytesLeft, cap.providerBytesLeft].every(n => Number.isSafeInteger(n) && n >= 0));
  let last = 0;
  for (const event of page.events) {
    valid(Number.isSafeInteger(event.seq) && event.seq > last && (!before || event.seq < before));
    last = event.seq;
  }
  if (older) page.events.push(...previous.window);
  page.window = page.events;
  return page;
}

export async function pinReferences(page, deal, read, selected) {
  const { offer, delivery, dispute, pending, cancellation } = deal;
  const rows = byNumber(page.window);
  const files = new Map();
  for (const item of [...(offer?.action.files || []), ...(delivery?.files || [])]) files.set(revision(item), item);
  for (const e of rows.values()) if (e.op === 'put') files.delete(revision(e.data));
  const wanted = new Set([...selected]);
  for (const item of [offer, delivery, cancellation, pending, dispute, dispute?.answer, dispute?.ruling]) {
    if (item) wanted.add(item.seq);
    for (const seq of item?.evidence || []) wanted.add(seq);
  }
  const missing = [...wanted].filter(seq => !rows.has(seq));
  valid(missing.length <= 56 && files.size <= 24);
  try {
    while (missing.length || files.size) {
      const seqs = missing.splice(0, 12);
      const { events } = await read({ op: 'refer', space: page.space, seqs, files: [...files.values()] });
      const needed = new Set(seqs);
      let last = 0;
      for (const event of events) {
        valid(event.seq > last && event.op !== 'request');
        const match = event.op === 'put' && files.delete(revision(event.data));
        valid(needed.delete(event.seq) || match);
        rows.set(event.seq, event);
        last = event.seq;
      }
      valid(!needed.size && !files.size);
    }
  } catch (error) {
    if (!['INVALID', 'NOT_FOUND', 'CONFLICT', 'UNAVAILABLE'].includes(error.code)) throw error;
    // A failed lookup never authorizes a delivery decision. Pausing uses only the verified deal.
    page.unverified = true;
  }
  page.events = sorted(rows.values());
  page.records = rows;
}

export function activity(row, date) {
  if (!row.activity) return '';
  const { phase, step, who, at } = row.activity;
  const task = {
    invitation: 'Invitation', negotiation: 'Discuss terms', approval: 'Review terms', funding: 'Fund escrow',
    delivery: 'Prepare delivery', acceptance: 'Review delivery', release: 'Authorize payment', paused: 'Payment paused',
    refund: 'Review refund', pending: 'Check receipt', answer: 'Answer case', decision: 'Human decision',
    execution: 'Execute decision', finished: 'Order complete', closed: 'Space closed',
  }[step];
  const actor = { buyer: 'Buyer', seller: 'Seller', both: 'Both owners', arbitrator: 'Human arbitrator' }[who];
  const state = { negotiation: 'Negotiating', funded: 'In escrow', released: 'Paid', refunded: 'Refunded',
    resolved: 'Decision executed' }[phase];
  return `<span class="activity">${state ? state + ' · ' : ''}${task}${actor ? ' · ' + actor : ''}</span>
    <small>${date(at)}</small>`;
}

export function capacity(page) {
  const cap = page.capacity;
  if (!cap) return '';
  const size = n => n >= 1048576 ? (Math.floor(n / 10485.76) / 100).toLocaleString('en') + ' MiB' :
    n.toLocaleString('en') + ' bytes';
  return `<p class="small">${cap.eventsLeft.toLocaleString('en')} ordinary event slots left ·
    ${size(cap.spaceBytesLeft)} in this space · ${size(cap.providerBytesLeft)} at the operator.</p>
    ${cap.reserved ? '<p class="small">One upload up to 1 MiB is reserved for the seller in person.</p>' : ''}`;
}

export function evidenceTools(page, provider, selected, { date, escape, button }) {
  const records = page.records || byNumber(page.events);
  const speaker = event => {
    if (event.actor === provider.arbitrator) return 'Human arbitrator';
    const creator = event.as === page.creator;
    const role = creator === (page.role === 'buyer') ? 'Buyer' : 'Seller';
    return role + (event.as === event.actor ? '' : ' via agent');
  };
  function details(seq, full = false) {
    const event = records.get(seq);
    if (!event || event.op === 'request') return `#${seq} · Load older events to view this citation.`;
    const { data, op, at } = event;
    const title = {
      say: 'Message', put: `${data.name} · version ${data.version}`, offer: 'Terms', deliver: 'Delivery',
      create: 'Invitation', admit: 'Admission', approve: 'Approval', fund: 'Funding', accept: 'Acceptance',
      challenge: 'Referral', retract: 'Withdrawal', decide: 'Ruling', settled: 'Ledger receipt',
      mediate: 'Split proposal', deposit: 'Advance', rule: 'Ruling', answer: 'Answer', execute: 'Execution',
      pause: 'Payment paused', resume: 'Pause removed', release: 'Release', refund: 'Refund',
      grant: 'Agent access granted', revoke: 'Agent access revoked', close: 'Space closed',
      cancel: 'Refund request', withdraw: 'Request withdrawn', respond: data.agree ? 'Agreement' : 'Objection',
    }[op] || op;
    const text = data.text || data.terms || data.note || data.reason || '';
    const excerpt = !full && text.length > 144 ? Array.from(text).slice(0, 140).join('') + '…' : text;
    return `<strong>#${seq} · ${escape(title)}</strong>
      <small>${speaker(event)} · ${date(at)}</small>${text ? `<span class="record">${escape(excerpt)}</span>` : ''}`;
  }
  function citations(seqs) {
    return (seqs || []).map(seq => {
      const event = records.get(seq);
      return `<div class="citation">${details(seq)}
        ${event?.op === 'put' ? button('download', 'Download version ' + event.data.version, seq, 'link') : ''}
        ${event && event.op !== 'request' ? `<details><summary>Original entry</summary>${details(seq, true)}
          <small>Signed by ${escape(event.actor)}</small>
          ${event.op === 'put' ? '<small>SHA-256 ' + escape(event.data.digest) + '</small>' : ''}
          </details>` : ''}</div>`;
    }).join('');
  }
  function picker(initial, required = []) {
    const chosen = new Set(initial || selected);
    const options = [...records.values()].filter(e => e.op !== 'request' && !required.includes(e.seq));
    options.sort((a, b) => b.seq - a.seq);
    const option = e => `<label class="check citation"><input type="checkbox" name="evidence" value="${e.seq}"
      ${chosen.has(e.seq) ? 'checked' : ''}><span>${details(e.seq)}</span></label>`;
    return `${required.length ? '<p>Required evidence</p>' + citations(required) : ''}
      ${options.filter(e => chosen.has(e.seq)).map(option).join('')}
      <details><summary>Choose evidence</summary>
      <small>Up to 12 entries in total. Load earlier activity before drafting to see more.</small>
      ${options.filter(e => !chosen.has(e.seq)).map(option).join('')}</details>`;
  }
  function cite(seq) {
    return button('cite', selected.has(seq) ? 'Remove citation' : 'Cite', seq, 'link');
  }
  return { details, citations, picker, cite, selected: () => selected.size ?
    `<section class="section"><h3>Selected evidence</h3>${citations([...selected])}</section>` : '' };
}

export function historyPanels({ space, identity, deal, official, draft, button, submit, escape, date, address }) {
  const cite = seq => deal?.cases?.cite?.(seq) || '';
  function author(event) {
    const buyer = (event.as === space.creator) === (space.role === 'buyer');
    const who = event.as === identity.address ? 'You' : buyer ? 'Buyer' : 'Seller';
    return event.actor === event.as ? who : who + ' · via agent';
  }

  function messages() {
    const notes = space.events.filter(e => e.op === 'say').reverse();
    const composer = space.state === 'open' && !official() && !deal?.finished ? `<form class="stack" data-form="say">
      <label>Message<textarea name="text" rows="3" placeholder="Write a message" maxlength="8192" required>
${escape(draft)}</textarea></label>
      <div class="between"><small>Shared with the other person and available for operator review.</small>${submit('Send message')}</div>
      </form>` : '';
    return `<h2>Conversation</h2>${composer}<div class="section">
      ${notes.map(e => `<article class="entry"><div class="between"><h3>${author(e)}</h3>
        <small>#${e.seq} · ${date(e.at)}</small></div><p class="record">${escape(e.data.text)}</p>${cite(e.seq)}</article>`).join('')
        || '<p>No messages in the activity shown.</p>'}</div>`;
  }

  function files() {
    const canWrite = !official() && space.state === 'open' && !deal?.finished;
    const groups = new Map();
    for (const event of space.events) {
      if (event.op !== 'put') continue;
      const id = event.data.file;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(event);
    }
    const latest = [...groups.values()].sort((a, b) => b.at(-1).seq - a.at(-1).seq);
    const rows = latest.map(versions => {
      const current = versions.at(-1);
      return `<article class="section"><div class="between"><h3>${escape(current.data.name)}</h3>
        ${canWrite && (!space.next || space.window) ? button('upload', 'Add version', current.seq, 'read') : ''}</div>
        ${versions.reverse().map(e => `<div class="row">
        <div class="between"><strong>Version ${e.data.version} · ${escape(e.data.name)}</strong>
        ${button('download', 'Download version ' + e.data.version, e.seq, 'link')}</div>
        <p class="small">#${e.seq} · ${e.data.size.toLocaleString('en')} bytes · ${author(e)} · ${date(e.at)}</p>
        ${deal ? '<p class="small">' + deal.fileLabel(e) + '</p>' : ''}
        ${cite(e.seq)}
        </div>`).join('')}</article>`;
    });
    return `<div class="between"><h2>File versions</h2>${canWrite ? button('upload', 'New file', '', 'primary') : ''}</div>
      <p class="small">Check the sender before opening a download. All versions stay on record.</p>
      ${deal && canWrite ? '<p class="small">' + deal.fileAdvice + '</p>' : ''}
      ${rows.join('') || '<p>No files in the activity shown.</p>'}${capacity(space)}`;
  }

  function eventDetails({ op, data, seq }) {
    switch (op) {
      case 'create': return 'Created the invitation as ' + data.role + '.';
      case 'request': return 'Requested entry.';
      case 'admit': return 'Admitted this address' + address(data.candidate);
      case 'close': return 'Closed the space.';
      case 'say': return `<p class="record">${escape(data.text)}</p>`;
      case 'put': return `Uploaded ${escape(data.name)} · version ${data.version} · ${data.size} bytes
        ${deal ? '<p class="small">' + deal.fileLabel({ data, seq }) + '</p>' : ''}
        <p class="small">SHA-256 ${escape(data.digest)}</p>${button('download', 'Download version ' + data.version, seq, 'link')}`;
      case 'grant': return 'Granted access until ' + date(data.until) + address(data.agent);
      case 'revoke': return 'Revoked access for' + address(data.agent);
      default: return deal.eventDetails({ op, data, seq });
    }
  }

  function timeline() {
    return `<h2>Shared history</h2>${(space.window || space.events).map(event =>
      `<article class="entry"><p class="small">#${event.seq} · ${date(event.at)}</p>
      <div>${eventDetails(event)}</div>
      <p class="small">${event.op === 'settled' ? 'Authorized by' : 'Signed by'}${address(event.actor)}
      ${event.actor === event.as ? '' : 'On behalf of' + address(event.as)}</p></article>`).join('')}`;
  }
  return { Messages: messages, Files: files, History: timeline };
}
