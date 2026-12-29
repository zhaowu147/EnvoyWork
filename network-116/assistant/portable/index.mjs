// An independent HTTP capability. No pair, referral, mailbox or automatic retry.
import { verifyCard } from '../../core/mesh.mjs';
import { verifyPortable } from '../../core/portable.mjs';
import { isId, isOwner, origin } from '../../core/wire.mjs';
import { actionBudget, cursor, fresh, prepareTextSearch, sharedRefresh } from '../connection/index.mjs';
import { prepareRead } from '../connection/batch.mjs';
import { check, createExchange, exact, Failure } from '../connection/wire.mjs';
import { createPortableHistory, matches, normalize } from '../finder/evidence.mjs';
import { plain } from '../finder/index.mjs';
import { copyDraft, deadline, identity, same } from '../publisher/records.mjs';

// A publisher can consult only the evidence of a connection supplied to it.
const connections = new WeakMap();

function observe(history, record, key) {
  const result = history.inspectRead(record, key, code => { throw new Failure(code); });
  check(result);
  return result.item;
}

function checkedPage(query, page, history) {
  check(exact(page, ['scope', 'records', 'cursor']) && page.scope === 'local'
    && Array.isArray(page.records) && page.records.length <= (query.limit ?? 20)
    && (page.cursor === null || (cursor(page.cursor) && page.cursor !== query.cursor)));
  const terms = query.terms.map(word => normalize(word.trim()));
  const seen = new Set();
  // Observe the entire page before deciding which records are still current.
  const items = page.records.map(record => observe(history, record));
  for (const { body } of page.records) {
    const key = body.owner + '/' + body.id;
    check(body.action === 'publish' && !seen.has(key) && matches(body, terms));
    seen.add(key);
  }
  const records = items.filter(item => item && history.current(item)).map(item => item.record);
  return { scope: 'local', records, cursor: page.cursor };
}

function checkedRead(key, reply, history) {
  check(exact(reply, ['status', 'record']));
  const { status, record } = reply;
  if (['missing', 'expired', 'conflict'].includes(status)) {
    check(record === null);
    // A null response has no signed version. Only the retained author's
    // own expiry can permanently rule out a version after clock rollback.
    const head = history.known(key);
    if (head?.expiresAt != null && head.expiresAt <= Date.now()) head.blocked = 'expired';
    return reply;
  }
  const item = observe(history, record, key);
  check(status === (record.body.action === 'withdraw' ? 'withdrawn' : 'active'));
  if (status === 'active' && (!item || !history.current(item))) {
    // A different carrier can lag. Never substitute its old body or invent
    // a signed withdrawal from a local high-water mark.
    return { status: item?.head.blocked === 'expired' ? 'expired' : 'conflict', record: null };
  }
  return { status, record: item.record };
}

function signed(input) {
  return { body: verifyPortable(input), signature: input.signature };
}

function checkedReceipt({ body }, receipt) {
  check(exact(receipt, ['status', 'owner', 'id', 'version'])
    && receipt.owner === body.owner && receipt.id === body.id && receipt.version === body.version
    && receipt.status === (body.action === 'publish' ? 'stored' : 'withdrawn'));
  return receipt;
}

export function createPortableReader() {
  const history = createPortableHistory();
  const pins = new Map();
  return Object.freeze({ connect: entry => open(entry, history, pins) });
}

export function connectPortable(entry) {
  return createPortableReader().connect(entry);
}

async function open(entry, history, pins) {
  check(origin(entry), 'INVALID_INPUT');
  check(pins.has(entry) || pins.size < 32, 'CAPACITY');
  const exchange = createExchange(entry);
  let site;
  let active = 0;
  const renew = sharedRefresh(async budget => {
    const info = await exchange('/v11/info', budget, {});
    check(exact(info, ['network', 'version', 'node', 'portable']) && info.network === 'EnvoyWork'
      && info.version === '116' && info.node === entry && exact(info.portable, ['version', 'card'])
      && info.portable.version === 1);
    let card;
    try {
      card = verifyCard(info.portable.card, entry);
    } catch {
      throw new Failure('UNAVAILABLE');
    }
    check(card.peer === null && card.mailKey === null);
    if (pins.has(entry)) check(pins.get(entry) === card.key);
    else check(pins.size < 32, 'CAPACITY');
    if (site) check(card.key === site.key && card.epoch === site.epoch && card.at >= site.at);
    const checked = Date.now();
    const until = performance.now() + Math.min(300_000, card.until - checked);
    check(!budget.signal.aborted && performance.now() < budget.end && card.until > checked);
    pins.set(entry, card.key);
    site = { key: card.key, epoch: card.epoch, at: card.at, expiresAt: card.until, checked, deadline: until };
  });
  await renew();

  async function call(name, data, verify) {
    check(active < 8, 'CAPACITY');
    active++;
    try {
      using budget = actionBudget();
      if (!fresh(site)) await renew(budget.end);
      check(fresh(site) && performance.now() < budget.end);
      const limit = name === 'search' ? data.limit ?? 20 : 1;
      const value = await exchange('/v11/' + name, budget, {
        data, reuse: name !== 'submit', maxBytes: Math.min(4 * 1024, 32 + 84 * limit) * 1024,
      });
      check(fresh(site));
      return verify(data, value, history);
    } finally {
      active--;
    }
  }

  const connection = Object.freeze({
    node: entry,
    async search(input) {
      return call('search', prepareTextSearch(input), checkedPage);
    },
    async read(input) {
      return call('read', prepareRead(input, false), checkedRead);
    },
    async submit(input) {
      const record = signed(input);
      const item = observe(history, record);
      check(item, 'CONFLICT');
      return call('submit', record, checkedReceipt);
    },
  });
  connections.set(connection, history);
  return connection;
}

// A reserved, non-routable local partition keeps CAS across all carriers.
// It is never used as a destination or included in a signed publication.
const partition = 'https://portable.invalid';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function draftOf(input) {
  const fields = ['action', 'id', 'text', 'keywords', 'expiresAt'];
  check(plain(input, [...fields, 'base'], ['action', 'id']), 'INVALID_INPUT');
  const { action, id } = input;
  check(isId(id) && ['publish', 'withdraw'].includes(action), 'INVALID_INPUT');
  const base = Object.hasOwn(input, 'base') ? signed(input.base) : null;
  if (base) check(base.body.action === 'publish' && base.body.id === id, 'INVALID_RECORD');
  if (action === 'withdraw') {
    check(base && plain(input, ['action', 'id', 'base']), 'INVALID_INPUT');
    return { action, id, base };
  }
  check(fields.every(key => Object.hasOwn(input, key)), 'INVALID_INPUT');
  const { text, keywords, expiresAt } = input;
  const draft = copyDraft({ text, keywords, expiresAt, audience: 'public', contact: false });
  return { action, id, base, ...draft };
}

function currentBase(history, owner, id, base) {
  const head = history.known({ owner, id });
  if (head) check(!head.withdrawn && base && head.version <= base.body.version, 'CONFLICT');
}

export function createPortablePublisher({ host }) {
  check(host && ['identity', 'signPortable', 'get', 'put'].every(key => typeof host[key] === 'function'),
    'INVALID_INPUT');
  const tickets = new WeakMap();

  async function load(owner, id, history) {
    const entry = await host.get(partition, id);
    if (entry === null) return { revision: 0, record: null };
    check(Number.isSafeInteger(entry?.revision) && entry.revision > 0
      && entry.value?.schema === 11, 'INVALID_STATE');
    const record = signed(entry.value.record);
    check(record.body.owner === owner && record.body.id === id, 'INVALID_STATE');
    if (history) observe(history, record);
    return { revision: entry.revision, record };
  }

  async function saved(id) {
    check(isId(id), 'INVALID_INPUT');
    const owner = await identity(host);
    check(owner, 'NO_OWNER');
    return (await load(owner, id)).record;
  }

  async function preview(connection, input) {
    const history = connections.get(connection);
    check(history, 'INVALID_INPUT');
    const draft = draftOf(input);
    const { id, action, base } = draft;
    const owner = await identity(host);
    if (base) {
      check(base.body.owner === owner, 'INVALID_RECORD');
      observe(history, base);
    }
    const { revision } = await load(owner, id, history);
    currentBase(history, owner, id, base);
    const version = (base?.body.version ?? 0) + 1;
    check(Number.isSafeInteger(version), 'CAPACITY');
    const at = Date.now();
    const until = deadline(at, draft);
    check(until > at, 'AUTH_EXPIRED');
    const view = freeze({
      ...draft, owner, createOwner: !owner, version, portable: 1, node: connection.node,
      operation: action === 'withdraw' ? 'Permanently withdraw this post'
        : base ? 'Edit this public post' : 'Publish a new public post',
      visibility: 'Public across independent indexes. Display only. No contact or mailbox.',
      approveBy: until,
    });
    tickets.set(view, { at, connection, revision, history });
    return view;
  }

  async function confirm(view, options) {
    const ticket = tickets.get(view);
    check(ticket, 'INVALID_INPUT');
    tickets.delete(view);
    if (!plain(options, ['approved']) || options.approved !== true) return { status: 'cancelled' };
    const { connection, at, revision, history } = ticket;
    const { action, id, base, version, text, keywords, expiresAt } = view;
    let owner = view.owner;
    function valid() {
      const now = Date.now();
      check(now >= at && now < view.approveBy, 'AUTH_EXPIRED');
      currentBase(history, owner, id, base);
    }
    valid();
    check(await identity(host) === owner, 'IDENTITY_CHANGED');
    if (!owner) {
      check(typeof host.ensureOwner === 'function', 'NO_OWNER');
      owner = await host.ensureOwner();
      check(isOwner(owner) && await identity(host) === owner, 'IDENTITY_CHANGED');
    }
    const prior = await connection.read({ owner, id });
    check(base ? prior.status !== 'withdrawn' : prior.status === 'missing', 'CONFLICT');
    check((await load(owner, id, history)).revision === revision, 'CONFLICT');
    valid();
    const body = { action, id, owner, portable: 1, version };
    if (action === 'publish') Object.assign(body, { audience: 'public', contact: false, text, keywords, expiresAt });
    const record = signed(await host.signPortable(structuredClone(body)));
    check(same(record.body, body), 'INVALID_RECORD');
    valid();
    const value = { schema: 11, record };
    const stored = await host.put(partition, id, revision, structuredClone(value));
    check(stored?.revision === revision + 1 && same(stored.value, value), 'INVALID_STATE');
    observe(history, record);
    try {
      check(await identity(host) === owner, 'IDENTITY_CHANGED');
      check(Date.now() >= at && Date.now() < view.approveBy, 'AUTH_EXPIRED');
      const receipt = await connection.submit(record);
      const state = await connection.read({ owner, id });
      if (same(state.record, record)) return { status: receipt.status, record };
      check(state.status === 'missing', 'CONFLICT');
    } catch (error) {
      if (error?.code === 'CONFLICT') return { status: 'conflict', record };
    }
    return { status: 'pending', record };
  }

  return Object.freeze({ preview, confirm, saved });
}
