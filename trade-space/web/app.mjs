import { digest, generateIdentity, isAddress, newId, sign } from '/protocol/client.mjs';
import { activity, historyPanels, readPage } from './current.mjs';

const $ = selector => document.querySelector(selector);
const view = $('#view');
const landing = view.innerHTML;
const dialog = $('dialog');
const encoder = new TextEncoder();
const idPattern = /^[a-f0-9]{32}$/;
const modern = () => provider.rules === 'trade-3.5';
const hasCases = () => provider.rules === 'trade-3.3' || modern();
const simulation = () => provider.rules === 'trade-3.2' || hasCases();
const dateFormat = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium', timeStyle: 'long',
});
const date = value => dateFormat.format(value);
const bytes = value => encoder.encode(value).length;
const opposite = role => role === 'buyer' ? 'seller' : 'buyer';
const label = value => value[0].toUpperCase() + value.slice(1);
const escape = value => String(value).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const address = value => `<bdi class="address">${escape(value)}</bdi>`;
const spaceLink = space => `${location.origin}/#space=${space}`;
const button = (name, text, value = '', style = '') =>
  `<button type="button" data-do="${name}" data-value="${escape(value)}" class="${style}">${escape(text)}</button>`;
const submit = text => `<button class="primary" type="submit">${escape(text)}</button>`;
const share = (title, value) => `<div class="share">
  <input aria-label="${title}" readonly value="${escape(value)}">
  ${button('copy', 'Copy', value, 'link')}</div>`;
const check = text => `<label class="check"><input type="checkbox" required>${escape(text)}</label>`;
const problem = message => { throw Object.assign(new Error(), { userMessage: message }); };

let provider;
let identity;
let importing;
let space;
let deal;
let invitation;
let actingFor;
let section;
let audit;
let draft = '';
let uploading;
let busy = false;
let retryPacket;
let retryAllowed = false;
const selected = new Set();
const reviewing = () => identity.address === provider.reviewer;
const arbitrating = () => hasCases() && identity.address === provider.arbitrator;
const official = () => reviewing() || arbitrating();
const namespace = () => `trade:${provider.provider}:`;
const keyName = owner => namespace() + 'key:' + owner;
const personal = name => namespace() + identity.address + ':' + name;
const keyList = prefix => Object.keys(localStorage).filter(k => k.startsWith(prefix));
const pending = () => keyList(personal('pending:')).map(k => JSON.parse(localStorage.getItem(k)));

function notice(text = '', error = false) {
  if (dialog.open) {
    $('#problem').textContent = text;
    if (text) $('#problem').scrollIntoView({ block: 'nearest' });
    return;
  }
  const node = $('#notice');
  node.textContent = text;
  node.classList.toggle('error', error);
  if (text && node.getBoundingClientRect().top < $('header').offsetHeight) window.scrollTo(0, 0);
}

function promptFor(title, content, action, approve) {
  $('#problem').textContent = '';
  const focusTitle = ['confirm-deal', 'confirm-case'].includes(action) ? ' tabindex="-1" autofocus' : '';
  $('#prompt').innerHTML = `<h2 id="prompt-title"${focusTitle}>${escape(title)}</h2>` +
    (action ? `<form class="stack" data-form="${action}">${content}${submit(approve)}</form>` : content);
  $('dialog [data-do="cancel"]').textContent = action ? 'Cancel' : 'Done';
  if (!dialog.open) dialog.showModal();
  if (focusTitle) $('#prompt-title').focus({ preventScroll: true });
  dialog.scrollTop = 0;
}

function dismiss() {
  dialog.close();
  $('#prompt').replaceChildren();
  importing = uploading = undefined;
  deal?.clearDraft();
}

function show(content) {
  view.innerHTML = content;
  const heading = $('h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  window.scrollTo(0, 0);
}

function layout(title, lead, body) {
  show(`<section class="grid stage"><aside data-plumb="col1"><h1>${escape(title)}</h1>${lead}</aside>
    <div data-plumb="col5">${body}</div></section>`);
}

function policy() {
  return `<div class="stack"><p>${escape(provider.policy)}</p>
    <p class="small">Operator at ${escape(location.origin)}${address(provider.provider)}</p>
    ${simulation() ? '<p class="small">Simulated ledger' + address(provider.ledger) + '</p>' : ''}
    ${hasCases() ? '<p class="small">Named human arbitrator for referred spaces' + address(provider.arbitrator) + '</p>' : ''}
    <p class="small">Read-only reviewer${address(provider.reviewer)}</p></div>`;
}

function terms() {
  if (simulation()) return `<p>Joining starts a negotiation. Formal work requires simulated escrow.
    After admission, the reviewer can inspect all events and versions. Records remain after closure.
    ${hasCases() ? 'The named arbitrator has access after a referral.' : ''}</p>
    <small>Operator · ${escape(location.origin)} · ${escape(provider.rules)}</small>
    <details><summary>Operator and retention policy</summary>${policy()}</details>`;
  return `<p>Once someone joins, the operator can inspect all shared history and file versions,
    including earlier events and everything kept after closure. Joining creates no contract, fees or payment.</p>
    <details><summary>Operator and retention policy</summary>${policy()}</details>`;
}

const errors = {
  INVALID: 'Check the address, file name and field limits, then try again.',
  DENIED: 'This address does not have permission. Check your address and access.',
  NOT_FOUND: 'No matching record was found. Check the original link and operator.',
  EXPIRED: 'Access or the request has expired. Check the time and refresh.',
  CONFLICT: 'The space has changed or this action was already taken. Refresh before continuing.',
  LIMIT: 'The service has reached a limit. Check the file size or try again later.',
  UNAVAILABLE: 'The service or signing key is unavailable. Check the connection and try again.',
};
const failure = code => Object.assign(new Error(), { code });

async function run(task) {
  if (busy) return;
  busy = true;
  document.body.setAttribute('aria-busy', 'true');
  notice();
  try {
    await task();
  } catch (error) {
    if (actingFor && ['EXPIRED', 'DENIED'].includes(error.code)) {
      dismiss();
      space = undefined;
      draft = '';
      layout('Access ended', '', '<a href="/" class="read">Back to your spaces</a>');
    }
    notice(error.userMessage || errors[error.code] || 'Unable to continue. Check browser storage and reload.', true);
  } finally {
    busy = false;
    document.body.removeAttribute('aria-busy');
  }
}

async function request(path, packet) {
  const response = await fetch(path, {
    method: packet ? 'POST' : 'GET', cache: 'no-store', credentials: 'omit',
    // WebKit sends Origin: null on a no-referrer POST. Only this origin may
    // receive the request. Exclude paths, fragments and all credentials.
    redirect: 'error', mode: 'same-origin', referrerPolicy: 'origin', signal: AbortSignal.timeout(15000),
    headers: packet ? { 'Content-Type': 'application/json' } : {},
    body: packet ? JSON.stringify(packet) : undefined,
  }).catch(() => { throw failure('UNAVAILABLE'); });
  const body = await response.json().catch(() => { throw failure('UNAVAILABLE'); });
  if (response.status === 200 && !packet) return body;
  if (response.status === 200 && body?.ok === true && body.result) return body.result;
  throw failure(body?.ok === false && Object.hasOwn(errors, body.error) ? body.error : 'UNAVAILABLE');
}

function packetFor(action, as = identity.address) {
  if (!localStorage.getItem(keyName(identity.address))) problem('This key was removed. Reload to switch addresses.');
  if (JSON.stringify(action).includes(identity.privateKey)) problem('Keep your private key on this device.');
  return sign(identity, provider.provider, action, { as });
}

async function read(action, as) {
  return request('/v1/action', await packetFor(action, as));
}

// Keep a receipt reference before sending, never a persistent copy of private drafts or files.
function recovery() {
  const node = $('#recovery');
  const item = identity && pending()[0];
  if (!item) return node.replaceChildren();
  node.innerHTML = `<div class="between"><div><strong>Unconfirmed ${escape(item.op)} request</strong>
    <p class="small">${date(item.at)} · ${escape(item.rid)}</p></div>
    ${button('receipt', 'Check receipt', item.rid, 'link')}</div>
    <p>Check the original request before making another change.</p>
    ${retryAllowed && retryPacket?.rid === item.rid ? button('retry', 'Retry the same request', item.rid, 'link') : ''}
    ${button('set-aside', 'Set aside this reference', item.rid)}`;
}

async function write(action) {
  if (pending().length) problem('Resolve the unconfirmed request at the top of the page first.');
  const packet = await packetFor(action, actingFor || identity.address);
  const { rid, at, as } = packet;
  const reference = { rid, at, as, op: action.op, space: action.space };
  localStorage.setItem(personal('pending:' + rid), JSON.stringify(reference));
  retryAllowed = false;
  retryPacket = packet;
  await send(packet, reference);
}

async function send(packet, reference) {
  let result;
  try {
    result = await request('/v1/action', packet);
    if (!idPattern.test(result.space) || (reference.space && result.space !== reference.space)
      || !Number.isSafeInteger(result.seq) || result.seq < 1) throw failure('UNAVAILABLE');
  } catch (error) {
    if (errors[error.code] && error.code !== 'UNAVAILABLE' && !retryAllowed) {
      localStorage.removeItem(personal('pending:' + reference.rid));
      retryPacket = undefined;
      throw error;
    }
    dismiss();
    recovery();
    problem('No confirmation arrived. Check the receipt before sending anything else.');
  }
  await confirmed(reference, result);
}

async function checkReceipt(rid) {
  const item = pending().find(p => p.rid === rid);
  if (!item) return recovery();
  const action = { op: 'receipt', target: rid };
  if (item.space) action.space = item.space;
  let result;
  try {
    result = await read(action, item.as);
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error;
    retryAllowed = retryPacket?.rid === rid && Math.abs(Date.now() - item.at) < 300000;
    recovery();
    problem('No receipt yet. The original request could still be in progress.');
  }
  await confirmed(item, result);
}

async function confirmed(item, result) {
  const { op, rid } = item;
  const target = result.space;
  if (!idPattern.test(target) || (item.space && item.space !== target)) throw failure('UNAVAILABLE');
  if (op === 'request') localStorage.setItem(personal('applied:' + target), '1');
  localStorage.removeItem(personal('pending:' + rid));
  retryAllowed = false;
  retryPacket = undefined;
  dismiss();
  recovery();
  if (['challenge', 'answer', 'mediate', 'rule', 'decide'].includes(op)) selected.clear();
  const message = {
    create: 'Invitation created. Share the link privately.',
    request: 'Request sent. Wait for the creator to admit you.',
    admit: 'Admission confirmed. You can now exchange messages and files.',
    say: 'Message sent.', put: `Version ${result.version} saved.`,
    grant: 'Agent access granted.', revoke: 'Agent access revoked.', close: 'Space closed permanently.',
  }[op];
  if (op === 'say') draft = '';
  if (op === 'request') {
    setRoute('space', target);
    return awaiting(target);
  }
  try {
    if (op === 'create' || target !== space?.space || item.as !== (actingFor || identity.address)) {
      setRoute('space', target);
      actingFor = item.as === identity.address ? undefined : item.as;
      space = undefined;
      draft = '';
      section = undefined;
    }
    if (!message && simulation()) section = deal?.cases?.handles(op) ? 'Case' : 'Agreement';
    await loadSpace(target, space?.events.at(-1)?.seq || 0, false, op === 'create');
    notice(message || deal?.message(op) || 'Command recorded. Check the latest status.');
  } catch {
    layout('Command recorded', '', button('refresh', 'Reload space', target, 'read'));
    notice((message || 'The escrow status is unconfirmed.') + ' Refresh to see the latest record.');
  }
}

// Only public addresses appear in the document. A portable key is checked with
// a local signature before the operator receives a single signed request.
function signInPage() {
  show(landing);
  if (simulation()) {
    $('.opening .half p').textContent = 'Discuss terms and exchange files privately. If you both agree, try the steps from simulated escrow to delivery and payment.';
  }
  if (location.hash.startsWith('#invite=')) {
    $('h1').textContent = 'You have an invitation.';
    $('.opening .half p').textContent = 'Use a trade address to check who invited you. You can review the invitation before requesting entry.';
  }
  for (const control of view.querySelectorAll('button')) control.disabled = false;
  const prefix = namespace() + 'key:';
  const saved = keyList(prefix).map(k => k.slice(prefix.length)).filter(isAddress);
  if (!saved.length) return;
  $('#saved').innerHTML = `<h3>Saved in this browser</h3>` + saved.map(owner =>
    `<div class="row">${address(owner)}${button('use', 'Use this address', owner, 'read')}</div>`).join('');
  $('[data-do="generate"]').classList.remove('primary');
}

async function validate(key) {
  try {
    await sign(key, provider.provider, { op: 'list', after: '' });
  } catch {
    problem('This trade key could not be verified. Choose the original key file in a browser with Ed25519 support.');
  }
}

async function login(key) {
  await validate(key);
  localStorage.setItem(keyName(key.address), JSON.stringify(key));
  sessionStorage.setItem(namespace() + 'active', key.address);
  identity = key;
  $('.account').hidden = false;
  dismiss();
  recovery();
  try {
    await route();
  } catch (error) {
    unavailable(errors[error.code] || 'Cannot load this page. Check the connection and try again.');
  }
}

async function inspectKey(file) {
  if (!file?.size || file.size > 4096) problem('Choose a small JSON trade key file.');
  let key;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    key = JSON.parse(text);
    if ((text.match(/:/g) || []).length !== 2) throw failure('INVALID');
  } catch {
    problem('Choose an original trade key file with one address and one private key.');
  }
  await validate(key);
  importing = key;
  const role = key.address === provider.arbitrator ? 'Named human arbitrator' :
    key.address === provider.reviewer ? 'Read-only operator reviewer' : 'Trade address';
  promptFor('Save this address?', `<p>${role}
    ${address(key.address)}</p><p>The private key stays in this browser profile. Only import on a trusted device.</p>`,
  'confirm-import', 'Import this address');
}

function identityDialog() {
  promptFor('Your trade address', `<div class="stack">
    <p>${arbitrating() ? 'Named human arbitrator' : reviewing() ? 'Read-only operator reviewer' : 'Signed in on this device'}</p>
    ${share('Current address', identity.address)}${address(identity.address)}
    <p>Switch to another address without removing this key. Keep a private backup before clearing browser data.</p>
    ${button('switch', 'Switch address', '', 'primary')}
    ${button('backup', 'Save a private backup', '', 'link')}
    ${button('forget', 'Forget this address', '', 'danger')}</div>`);
}

function logout(forget) {
  sessionStorage.removeItem(namespace() + 'active');
  if (forget) localStorage.removeItem(keyName(identity.address));
  identity = undefined;
  if (!location.hash.startsWith('#invite=')) history.replaceState(null, '', '/');
  location.reload();
}

function setRoute(kind, target) {
  // WebKit limits repeated history writes. Activity in the same space keeps its URL.
  const hash = `#${kind}=${target}`;
  if (location.hash !== hash) history.replaceState(null, '', '/' + hash);
}

async function route() {
  const match = /^#(invite|space)=([0-9a-f]{32})$/.exec(location.hash);
  if (!match && !location.hash) return listSpaces('');
  if (!match) return unavailable('Check the original link. This one is incomplete.');
  const [, kind, target] = match;
  if (kind === 'space' || official() || localStorage.getItem(personal('applied:' + target))) {
    return loadSpace(target);
  }
  try {
    invitation = await read({ op: 'preview', space: target });
  } catch (error) {
    if (error.code === 'CONFLICT') return loadSpace(target);
    throw error;
  }
  if (invitation.rules !== provider.rules || invitation.space !== target) throw failure('INVALID');
  if (invitation.creator === identity.address) return loadSpace(target, 0, false, true);
  const role = opposite(invitation.role);
  layout('Review invitation', `<p>The ${invitation.role} invited you to join as the ${role}.</p>
    <p class="small">Apply before ${date(invitation.expires)}.</p>`,
  `<h2>Check who invited you</h2><div class="stack">
    <p>Creator’s trade address${address(invitation.creator)}</p>
    <p>Compare this address through a separate trusted channel. The creator must also confirm yours.</p>
    ${simulation() ? terms() : policy()}</div><form class="stack" data-form="request">
    ${check('I checked the creator and accept the operator’s policy.')}
    ${submit('Request entry as ' + role)}</form>`);
}

function awaiting(target) {
  layout('Entry requested', `<p>Your request alone gives no access to this space.</p>`,
    `<h2>Confirm your address</h2><p>Give the creator your full address through a separate trusted channel.
      They can admit only one person. If the invitation has ended, ask them to check the outcome.</p>
      <div class="section">${address(identity.address)}${button('copy', 'Copy address', identity.address, 'link')}</div>
      <div class="tools">${button('refresh', 'Check admission', target, 'primary')}<a href="/">Your spaces</a></div>`);
}

function unavailable(message) {
  layout('Check access', `<p>${escape(message)}</p>`, `<div class="tools">
    <a class="primary" href="${escape(location.href)}">Try again</a>
    <a class="read" href="/">Your spaces</a></div>`);
}

function stateName(row) {
  if (row.state === 'waiting') return row.expires <= Date.now() ? 'Invitation expired' : 'Waiting for admission';
  if (row.state === 'closed' && !row.peer) return 'Invitation cancelled';
  return label(row.state);
}

const listPages = [];
async function listSpaces(after, back = false) {
  const { spaces, next } = await read({ op: 'list', after });
  if (back) listPages.pop();
  else if (after !== listPages.at(-1)) listPages.push(after);
  const mine = !official();
  const applied = personal('applied:');
  const requests = mine ? keyList(applied).map(k => k.slice(applied.length)).filter(id => idPattern.test(id)) : [];
  const rows = spaces.map(row => `<a class="row read" href="/#space=${row.space}"><div>
    <strong>${escape(row.title)}</strong><span class="small">${stateName(row)}
    ${mine ? ' · ' + label(row.creator === identity.address ? row.role : opposite(row.role)) : ''}</span>
    ${activity(row, date)}</div></a>`).join('');
  layout(mine ? 'Your spaces' : arbitrating() ? 'Referred cases' : 'Operator review', mine ?
    `<p>Start a space or follow a private invitation link.</p>
     <div class="actions">${button('create', 'New invitation', '', 'primary')}</div>` :
    arbitrating() ? '<p>You are the named human arbitrator. Review only referred spaces. Your access is logged. You cannot move funds.</p>' :
    '<p>Read-only access starts after admission. The operator records your inspections.</p>',
  `<div class="between"><h2>${mine ? 'Spaces and invitations' : arbitrating() ? 'Case records' : 'Admitted spaces'}</h2>
    ${button('list', 'Refresh', after, 'link')}</div>
    ${rows || '<p>No spaces to show yet.</p>'}
    <div class="tools">
      ${listPages.length > 1 ? button('previous', 'Previous page') : ''}
      ${next ? button('list', 'Next page', next, 'read') : ''}
    </div>
    ${requests.length ? `<h3 class="section">Requests sent from this browser</h3>` + requests.map(id =>
      `<div class="between"><a class="read" href="/#space=${id}">Check entry · ${id.slice(-8)}</a>
       ${button('hide', 'Hide request', id)}</div>`).join('') : ''}
    ${mine ? `<details><summary>Open a space as an agent</summary>
    <form data-form="represent" class="stack">
      <p>Use a space link and the address of the person who granted you access. This applies to one space only.</p>
      <label>Space link<input name="link" type="url" required></label>
      <label>Owner’s trade address<input name="owner" required autocapitalize="off" spellcheck="false"></label>
      ${submit('Open as agent')}</form></details>` : ''}`);
}

function newInvitation() {
  promptFor('New invitation', `<label>Space title<input name="title" maxlength="160" required autofocus></label>
    <label class="choice">Your role<select name="role"><option value="buyer">Buyer</option><option value="seller">Seller</option></select></label>
    <p>The invitation lasts 24 hours. You choose whom to admit.</p>${terms()}
    ${check('I accept the operator’s policy.')}`, 'create', 'Create invitation');
}

// A known rejection invalidates the decision, never any draft text. An unknown
// command outcome follows the separate receipt-recovery path in send().
async function changedDecision(confirmedConflict) {
  const target = space.space;
  dismiss();
  const message = confirmedConflict ? 'Trade status changed. This instruction was not carried out.' :
    'The current status could not be verified. This instruction was not sent.';
  try {
    await loadSpace(target, space.events.at(-1)?.seq || 0);
    notice(message + ' Review the latest status before deciding.', true);
  } catch {
    layout('Check trade status', '', button('refresh', 'Reload space', target, 'read'));
    notice(message + ' The latest record is unavailable. Reload before continuing.', true);
  }
}

async function loadSpace(target, after = 0, older = false, waiting = false) {
  let page;
  let nextDeal;
  const access = action => read(action, actingFor);
  if (target !== space?.space) selected.clear();
  try {
    page = await readPage({ read: access, target, previous: space, after, older, modern: modern(),
      waiting: waiting || (space?.space === target && !space.peer) });
    if (simulation() && page.peer) {
      const { openDeal } = await import('./deal.mjs');
      nextDeal = await openDeal({
        provider, page, owner: official() || actingFor ? null : identity.address, arbitrating: arbitrating(),
        read: access, write, selected,
        ui: { button, check, promptFor, escape, address, date, problem, changedDecision, save,
          backupReminder: () => localStorage.getItem(personal('needsBackup')) === 'yes' },
      });
    }
  } catch (error) {
    if (error.code === 'DENIED' && !actingFor && localStorage.getItem(personal('applied:' + target))) {
      awaiting(target);
      return notice('No access yet. The creator may still be reviewing requests.', true);
    }
    if (error.code === 'DENIED' || error.code === 'EXPIRED') {
      space = undefined;
      unavailable('Check the address and your current permission with the creator.');
    }
    throw error;
  }
  localStorage.removeItem(personal('applied:' + target));
  space = page;
  deal = nextDeal;
  if (!deal?.cases?.cite) selected.clear();
  setRoute('space', target);
  if (!section || section === 'Invitation') {
    section = page.state === 'waiting' ? 'Invitation' : 'Messages';
    if (modern() && page.peer) section = deal.cases.active || arbitrating() ? 'Case' : 'Agreement';
  }
  if (deal?.cases?.visible && arbitrating() && !after && section === 'Messages') section = 'Case';
  if (section === 'Case' && !deal?.cases?.visible) section = 'Agreement';
  if (section === 'Audit') return loadAudit(0);
  showSpace();
}

function showSpace() {
  const { title, role, creator, state, events, next } = space;
  const tabs = state === 'waiting' ? ['Invitation', 'History'] : ['Messages', 'Files', 'People', 'History'];
  if (deal) tabs.splice(1, 0, 'Agreement');
  if (deal?.cases?.visible) tabs.splice(2, 0, 'Case');
  if (reviewing()) tabs.push('Audit');
  const user = actingFor || identity.address;
  const roleText = arbitrating() ? 'Named human arbitrator' : reviewing() ? 'Read-only review' :
    (actingFor ? 'Acting for the ' : 'You are the ') + (user === creator ? role : opposite(role));
  const panels = { Invitation: waiting, Agreement: deal?.panel, Case: deal?.cases?.panel, People: people,
    Audit: reviews, ...historyPanels({ space, identity, deal, official, draft, button, submit, escape, date, address }) };
  const last = events.at(-1)?.seq || 0;
  layout(title, `<p>${stateName(space)} · ${roleText}</p>${actingFor ? address(actingFor) : ''}
    ${deal && !['Agreement', 'Case'].includes(section) ? '<p class="small">' + escape(deal.summary) + '</p>' : ''}
    <div class="tools">${button('refresh', 'Refresh', space.space, 'link')}
    ${button('copy', 'Copy space link', spaceLink(space.space))}</div>
    ${state === 'closed' ? '<p class="small">History remains available. No further changes are possible.</p>' : ''}`,
    `<div role="tablist" aria-label="Space sections" class="tabs">${tabs.map(tab =>
      `<button role="tab" id="tab-${tab}" aria-controls="panel" aria-selected="${tab === section}"
        tabindex="${tab === section ? 0 : -1}" data-do="tab" data-value="${tab}">${tab}</button>`).join('')}</div>
      <section role="tabpanel" id="panel" aria-labelledby="tab-${section}">
      ${space.window ? '' : next && section !== 'Audit' ? `<p>Showing events through #${last}. Newer activity is still available.</p>
       ${button('more', 'Load next events', '', 'read')}` : ''}
      ${deal?.cases?.cite && ['Messages', 'Files'].includes(section) ?
        `<div id="cited" aria-live="polite">${citationLink()}</div>` : ''}
      ${panels[section]()}
      ${next && space.window && ['Files', 'Messages', 'People', 'History'].includes(section) ?
        button('older', 'Load older events', '', 'link') : ''}</section>`);
}

function citationLink() {
  return selected.size ? button('tab', 'Review citations (' + selected.size + ')', 'Case', 'link') : '';
}

function waiting() {
  const requests = space.events.filter(e => e.op === 'request');
  const valid = space.expires > Date.now();
  return `<h2>${valid ? 'Invite one person' : 'Invitation expired'}</h2>
    ${valid ? `<p>Share the link privately. It expires on ${date(space.expires)}. Keep this page to review requests.</p>
    <div class="section">${share('Invitation link', location.origin + '/#invite=' + space.space)}</div>
    <h3>Entry requests</h3><p>Confirm the full trade address with the person through another trusted channel.</p>
    ${requests.map(e => `<div class="row">${address(e.actor)}<div class="tools">
    ${button('copy', 'Copy address', e.actor, 'link')}${button('admit', 'Review request', e.actor, 'read')}</div></div>`).join('')
      || '<p class="small">No requests yet. Refresh after the other person applies.</p>'}` :
    '<p>Create a new invitation if you still want to connect.</p>'}
    <div class="section">${button('close', 'Cancel invitation', '', 'danger')}</div>`;
}

function people() {
  const grants = new Map();
  for (const { op, data, as } of space.events) {
    const key = as + ':' + data.agent;
    if (op === 'grant') grants.set(key, { ...data, as });
    if (op === 'revoke') grants.delete(key);
  }
  const owner = !official() && !actingFor && space.state === 'open';
  const agents = space.state === 'open' ? [...grants.values()].filter(g => g.until > Date.now()) : [];
  return `<h2>Participants</h2>
    ${[space.creator, space.peer].map((user, i) => user ? `<div class="row"><h3>
    ${label(i ? opposite(space.role) : space.role)}${user === identity.address ? ' · You' : ''}</h3>
    ${address(user)}${button('copy', 'Copy address', user, 'link')}</div>` : '').join('')}
    <div class="between"><h2>Agent access</h2>${owner && !space.next && !deal?.finished && !deal?.posting ? button('grant', 'Grant access', '', 'primary') : ''}</div>
    ${deal ? '<p class="small">Agents can inspect the agreement but cannot propose, approve, deliver or authorize payments.</p>' : ''}
    ${space.next ? '<p>Load the remaining events to see all grants.</p>' :
      agents.map(g => `<div class="row"><p>For the ${g.as === space.creator ? space.role : opposite(space.role)}
        until ${date(g.until)}</p>${address(g.agent)}
        ${owner && g.as === identity.address ? button('revoke', 'Revoke access', g.agent, 'danger') : ''}</div>`).join('')
        || '<p>No active grants.</p>'}
    ${owner && deal?.canClose !== false ? `<div class="section">${button('close', 'Close space', '', 'danger')}</div>` : ''}`;
}

async function loadAudit(after) {
  const page = await read({ op: 'audit', space: space.space, after });
  audit = { ...page, after };
  showSpace();
}

function reviews() {
  const action = { list: 'Listed space', history: 'Read history', get: 'Retrieved file', audit: 'Read review log',
    recent: 'Read recent activity', refer: 'Checked cited entries',
    deal: 'Inspected agreement' };
  return `<h2>Review log</h2><p>Each inspection is recorded. This page shows entries before your current read.</p>
    ${audit.entries.map(entry => `<article class="entry">
      <h3>${action[entry.op]}${entry.version ? ' · version ' + entry.version : ''}</h3>
      <p class="small">#${entry.seq} · ${date(entry.at)}
        ${hasCases() ? (entry.actor === provider.arbitrator ? ' · Human arbitrator' : ' · Read-only reviewer') : ''}</p>${address(entry.actor)}
      ${entry.file ? `<p class="small">File ${escape(entry.file)}</p>` : ''}
      ${entry.position ? `<p class="small">After ${escape(entry.position)}</p>` : ''}</article>`).join('')}
    <div class="tools">${audit.after ? button('audit', 'First page', 0) : ''}
    ${audit.next ? button('audit', 'Next reviews', audit.next, 'read') : ''}</div>`;
}

function revision(seq) {
  return space.events.find(e => e.seq === Number(seq) && e.op === 'put').data;
}

function uploadDialog(seq) {
  uploading = seq ? revision(seq) : null;
  promptFor(seq ? 'Add a version' : 'Share a file', `<p>${seq ?
    `Add a revision to ${escape(uploading.name)} after version ${uploading.version}.` :
    'The original will stay available to both participants and the operator.'}</p>
    <label>Choose a file<input type="file" name="file" required></label>
    <small>Up to 1 MiB. Never share a private key or a draft you want to keep to yourself.</small>`,
  'put', seq ? 'Upload version' : 'Upload file');
}

async function upload(file) {
  if (!file.size || file.size > 1048576) problem('Choose a nonempty file of at most 1 MiB.');
  if (bytes(file.name) > 180) problem('Shorten the file name to at most 180 UTF-8 bytes.');
  const data = new Uint8Array(await file.arrayBuffer());
  const decoded = new TextDecoder().decode(data);
  if (decoded.includes(identity.privateKey) || (/"privateKey"\s*:/.test(decoded) && decoded.includes('trade1_'))) {
    problem('This looks like a private key. Keep it on your device.');
  }
  let binary = '';
  for (let offset = 0; offset < data.length; offset += 16384) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 16384));
  }
  await write({ op: 'put', space: space.space, file: uploading?.file || newId(),
    base: uploading?.version || 0, name: file.name, content: btoa(binary) });
}

function save(bytes, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

async function download(meta) {
  const { file, version } = meta;
  const data = await read({ op: 'get', space: space.space, file, version }, actingFor);
  const content = Uint8Array.from(atob(data.content), c => c.charCodeAt(0));
  if (content.length !== meta.size || await digest(content) !== meta.digest ||
      ['file', 'version', 'size', 'digest', 'name'].some(key => meta[key] !== data[key])) {
    problem('The file does not match the recorded revision. Nothing was saved.');
  }
  save(content, meta.name);
  notice(`Version ${version} verified. Download started.`);
}

function confirmAddress(action, title, value, text, approve) {
  promptFor(title, `<input type="hidden" name="target" value="${escape(value)}">
    ${address(value)}${check(text)}`, action, approve);
}

async function click(name, value) {
  switch (name) {
    case 'policy':
      if (!provider) problem('The operator is unavailable. Reload before continuing.');
      return promptFor('How it works', policy());
    case 'cancel': return dismiss();
    case 'generate': {
      const key = await generateIdentity();
      if (simulation()) localStorage.setItem(namespace() + key.address + ':needsBackup', 'yes');
      return login(key);
    }
    case 'use': return login(JSON.parse(localStorage.getItem(keyName(value))));
    case 'import': return promptFor('Import a trade key', `<p>Choose your private file on this device.
      You can check its address before saving. The file stays local.</p>
      <label>Trade key file<input name="key" type="file" required></label>`, 'import', 'Check address');
    case 'identity': return identityDialog();
    case 'switch': return logout(false);
    case 'backup': return promptFor('Save a private backup?', `<p>This file gives full access to your address.
      Store it privately. Never send it to anyone or add it to a space.</p>`, 'backup', 'Download private file');
    case 'forget': return confirmAddress('forget', 'Forget this address?', identity.address,
      'I understand that without a backup I will lose access. Shared records will remain.', 'Remove local key');
    case 'list': return listSpaces(value);
    case 'previous': return listSpaces(listPages.at(-2), true);
    case 'hide':
      localStorage.removeItem(personal('applied:' + value));
      return listSpaces(listPages.at(-1));
    case 'copy':
      try {
        await navigator.clipboard.writeText(value);
        return notice('Copied.');
      } catch {
        promptFor('Copy manually', `<input aria-label="Copy manually" readonly value="${escape(value)}">`);
        return $('#prompt input').select();
      }
    case 'receipt': return checkReceipt(value);
    case 'retry': {
      const item = pending().find(p => p.rid === value);
      if (!item || !retryAllowed || retryPacket?.rid !== value ||
        Math.abs(Date.now() - item.at) >= 300000) problem('Check the receipt again before continuing.');
      return send(retryPacket, item);
    }
    case 'set-aside': return confirmAddress('set-aside', 'Set aside this reference?', value,
      'I saved this reference for later checks. The outcome is unknown and another submission could create a duplicate.',
      'Set aside');
    case 'create': return newInvitation();
    case 'deal': return deal.begin(value);
    case 'receipts': return deal.saveCopy();
    case 'skip-backup':
      localStorage.removeItem(personal('needsBackup'));
      return $('#backup-reminder')?.remove();
    case 'cite': {
      const seq = Number(value);
      if (selected.has(seq)) selected.delete(seq);
      else {
        if (selected.size >= deal.cases.limit) problem('The citation limit includes any required evidence.');
        selected.add(seq);
      }
      const control = view.querySelector(`[data-do="cite"][data-value="${seq}"]`);
      control.textContent = selected.has(seq) ? 'Remove citation' : 'Cite';
      $('#cited').innerHTML = citationLink();
      return;
    }
    case 'case': return deal.cases.begin(value);
    case 'case-edit': return deal.cases.editDraft();
    case 'edit-deal': return deal.editDraft();
    case 'refresh': return loadSpace(value, space?.events.at(-1)?.seq || 0);
    case 'more': return loadSpace(space.space, space.next);
    case 'older': return loadSpace(space.space, 0, true);
    case 'audit': return loadAudit(Number(value));
    case 'tab':
      if (value === 'Audit') {
        await loadAudit(0);
      }
      section = value;
      showSpace();
      return $('#tab-' + value).focus({ preventScroll: true });
    case 'upload': return uploadDialog(value);
    case 'download': return download(revision(value));
    case 'admit': return confirmAddress('admit', 'Admit this person?', value,
      'I verified this exact address with the person outside this space. No other applicant can join.',
      'Admit this person');
    case 'grant': return promptFor('Grant agent access', `<p>This key can read the full history, download files,
      send messages and add file versions as you in this space only. You can revoke access at any time.</p>
      <label>Agent’s trade address<input name="agent" required autocapitalize="off" spellcheck="false"></label>
      <label>Days of access<input name="days" type="number" min="1" max="30" value="1" required></label>`,
    'grant', 'Review access');
    case 'revoke': return confirmAddress('revoke', 'Revoke agent access?', value,
      'Stop this agent from reading or writing in this space. Copies already saved may remain.', 'Revoke now');
    case 'close': {
      const cancel = space.state === 'waiting';
      return promptFor(cancel ? 'Cancel this invitation?' : 'Close this space?', `<p>${cancel ?
        'Nobody will be able to join. You can still see its history.' :
        'Both participants keep the shared record. Agent access ends and the operator can still inspect the space.'}</p>
        ${check('I understand this cannot be undone.')}`, 'close', cancel ? 'Cancel permanently' : 'Close permanently');
    }
  }
}

async function handleForm(form) {
  const data = new FormData(form);
  const target = data.get('target');
  const op = form.dataset.form;
  const here = space?.space;
  switch (op) {
    case 'import': return inspectKey(data.get('key'));
    case 'confirm-import': return login(importing);
    case 'forget': return logout(true);
    case 'backup':
      save(JSON.stringify(identity), 'trade-key.json');
      localStorage.removeItem(personal('needsBackup'));
      $('#backup-reminder')?.remove();
      dismiss();
      return notice('Private backup download started. Keep it safe.');
    case 'set-aside':
      localStorage.removeItem(personal('pending:' + target));
      retryPacket = undefined;
      dismiss();
      return recovery();
    case 'create': {
      const title = data.get('title');
      if (!title.trim() || bytes(title) > 160) problem('Give the space a title of 1 to 160 UTF-8 bytes.');
      return write({ op, title, role: data.get('role'), rules: provider.rules });
    }
    case 'request': return write({ op, creator: invitation.creator, space: invitation.space, rules: provider.rules });
    case 'draft-offer':
    case 'draft-deliver':
    case 'confirm-deal': return deal.submitForm(op, data);
    case 'draft-case':
    case 'confirm-case': return deal.cases.submitForm(op, data);
    case 'admit': return write({ op, candidate: target, space: here });
    case 'close': return write({ op, space: here });
    case 'say': {
      const text = form.elements.text.value;
      if (!text.trim() || bytes(text) > 8192) problem('Write a message of 1 to 8,192 UTF-8 bytes.');
      return write({ op, text, space: here });
    }
    case 'put': return upload(data.get('file'));
    case 'grant': {
      const agent = data.get('agent').trim();
      if (!isAddress(agent) || [space.creator, space.peer, provider.reviewer, provider.arbitrator].includes(agent)) {
        problem('Choose a separate trade address for the agent.');
      }
      const until = Date.now() + Number(data.get('days')) * 86400000;
      return promptFor('Confirm access', `<input type="hidden" name="target" value="${agent}">
        <input type="hidden" name="until" value="${until}">${address(agent)}
        ${check('I trust this agent to read and share messages and files as me until ' + date(until) + '.')}`,
      'allow', 'Grant this agent access');
    }
    case 'allow': return write({ op: 'grant', space: here, agent: target, until: Number(data.get('until')) });
    case 'revoke': return write({ op, space: here, agent: target });
    case 'represent': {
      const link = data.get('link').trim();
      const id = link.split('#space=')[1];
      const owner = data.get('owner').trim();
      if (!id || !idPattern.test(id) || link !== spaceLink(id) || !isAddress(owner) ||
          owner === identity.address || owner === provider.reviewer || owner === provider.arbitrator) {
        problem('Use an exact space link from this operator and the granting owner’s address.');
      }
      actingFor = owner;
      try {
        return await loadSpace(id);
      } catch (error) {
        actingFor = undefined;
        throw error;
      }
    }
  }
}

document.addEventListener('click', event => {
  const control = event.target.closest('button[data-do]');
  if (control) run(() => click(control.dataset.do, control.dataset.value));
});
document.addEventListener('submit', event => {
  event.preventDefault();
  run(() => handleForm(event.target));
});
document.addEventListener('input', event => {
  if (event.target.name === 'text') draft = event.target.value;
  if (event.target.form?.dataset.form === 'draft-offer') deal.updateComparison(event.target.form);
});
document.addEventListener('keydown', event => {
  if (event.target.role !== 'tab') return;
  const tabs = [...document.querySelectorAll('[role=tab]')];
  const i = tabs.indexOf(event.target);
  const next = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length,
    Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  tabs[next].click();
});
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  if (!busy) dismiss();
});
window.addEventListener('storage', event => {
  if (identity && (event.key === null || (event.key === keyName(identity.address) && !event.newValue))) {
    location.reload();
  } else if (identity && event.key?.startsWith(personal('pending:'))) recovery();
});
window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

async function start() {
  try {
    provider = await request('/v1/provider');
    const compatible = simulation() ? provider.simulation === true && idPattern.test(provider.ledger)
      && provider.ledger !== provider.provider : provider.rules === 'trade-3.1'
      && !Object.hasOwn(provider, 'simulation') && !Object.hasOwn(provider, 'ledger');
    const roles = hasCases() ? isAddress(provider.arbitrator) && provider.arbitrator !== provider.reviewer :
      !Object.hasOwn(provider, 'arbitrator');
    if (provider.v !== 1 || !compatible || !roles || !idPattern.test(provider.provider) ||
        !isAddress(provider.reviewer) || typeof provider.policy !== 'string') throw failure('INVALID');
  } catch {
    return unavailable('The operator could not be verified. No address has been used.');
  }
  const pin = JSON.stringify([provider.provider, provider.reviewer, provider.rules, provider.policy,
    ...(simulation() ? [provider.ledger] : []), ...(hasCases() ? [provider.arbitrator] : [])]);
  if (localStorage.getItem('trade:provider') && localStorage.getItem('trade:provider') !== pin) {
    return unavailable('The operator or policy has changed. Verify the original store before continuing.');
  }
  localStorage.setItem('trade:provider', pin);
  $('.simulation').hidden = !simulation();
  if (simulation()) $('.simulation span').textContent =
    `${provider.rules} · No real funds. Records remain after closure.`;
  const owner = sessionStorage.getItem(namespace() + 'active');
  const saved = owner && localStorage.getItem(keyName(owner));
  if (!saved) return signInPage();
  await login(JSON.parse(saved));
}

run(start);
