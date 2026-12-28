// Optional assistant-side orchestration. Only the host may use signing keys.
import { ownsRoute } from '../postbox/index.mjs';
import { randomUUID } from 'node:crypto';
import { isId, isOwner } from '../../core/index.mjs';
import {
  check, copyDraft, current, deadline, destination, fail, identity, previewOf, retryOption, same, signed,
} from './records.mjs';
import { conflict, journal, nextOperation, summary, withinAuthorization } from './journal.mjs';

const safeCodes = new Set([
  'INVALID_INPUT', 'INVALID_RECORD', 'INVALID_STATE', 'IDENTITY_UNKNOWN', 'IDENTITY_CHANGED',
  'TARGET_CHANGED', 'PREVIEW_CHANGED', 'AUTH_EXPIRED', 'CAPACITY', 'BUSY', 'NOT_FOUND',
]);
const confirming = new WeakSet();

function supports(host, ...methods) {
  return host && methods.every(name => typeof host[name] === 'function');
}

function fitsPrior(value, state) {
  return value.base === null ? state.status === 'missing'
    : state.status === 'active' && same(state.record, value.base);
}

// An explicit withdrawal may supersede an unresolved publication. It depends
// on a fresh, signed original, never on the version we merely tried to submit.
function usableBase(value, record, withdrawing) {
  if (!value) return true;
  if (value.status === 'withdrawn' || value.observed?.action === 'withdraw') return false;
  if (value.status === 'published') {
    // A newer signed edit from the other site may already have synchronized.
    // It still needs a new preview and an exact second read at this site.
    return same(record, value.record) || (value.pair && record.body.version > value.record.body.version);
  }
  if (value.status === 'pending') {
    if (!withdrawing) return false;
    if (same(record, value.base)) return !value.acknowledged;
    return same(record, value.record);
  }
  const known = value.observed ?? value.record.body;
  if (record.body.version !== known.version) return record.body.version > known.version;
  return value.observed?.signature === record.signature
    && (withdrawing || known.version > value.record.body.version);
}

export function createPublisher(options) {
  const { channel, host, confirm } = options ?? {};
  check(channel && typeof channel === 'object');
  const target = destination(channel);
  const { node, pair } = target;
  const site = pair ? { node, peer: target.peer, pair, scope: 'local' } : { node };
  let busy = false;

  async function run(id, work) {
    check(!busy && !confirming.has(host), 'BUSY');
    busy = true;
    try {
      target.pinned();
      return await work();
    } catch (error) {
      if (error?.code === 'CONFLICT') return { status: 'conflict', ...site, id };
      fail(safeCodes.has(error?.code) ? error.code : 'UNAVAILABLE');
    } finally {
      busy = false;
    }
  }

  function checkContact(contact) {
    if (!contact) return;
    check(contact.until > Date.now(), 'AUTH_EXPIRED');
    check(target.permits(contact) && ownsRoute(host, contact), 'INVALID_RECORD');
  }

  async function ask(preview) {
    target.pinned();
    const presented = structuredClone(preview);
    check(!confirming.has(host), 'BUSY');
    confirming.add(host);
    let timer;
    try {
      const expiration = new Promise(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(1, preview.retryUntil - Date.now()));
        timer.unref?.();
      });
      const answer = await Promise.race([confirm(presented), expiration]);
      check(Date.now() < preview.retryUntil, 'AUTH_EXPIRED');
      if (answer !== true) return false;
      check(same(preview, presented), 'PREVIEW_CHANGED');
      target.pinned();
      return true;
    } finally {
      clearTimeout(timer);
      confirming.delete(host);
    }
  }

  // Nothing goes to the transport before the host's CAS and a matching read
  // of the durable entry. This also fences a competing local revision.
  async function dispatch(store, entry) {
    const { value } = entry;
    const { id, owner } = value.record.body;
    check(same(await store.load(id), entry), 'CONFLICT');
    check(await identity(host) === owner, 'IDENTITY_CHANGED');
    if (!await store.compatible(value.record)) return summary(value, 'conflict');
    if (!withinAuthorization(value)) return summary(value, 'pending', 'AUTH_EXPIRED');

    checkContact(value.record.body.contact);
    let receipt;
    try {
      receipt = await target.send(value.record);
      if (receipt === 'conflict') return await conflict(store, entry);
      if (receipt === 'acknowledged') {
        entry = await store.save(entry, { ...value, acknowledged: true });
      }
      return await reconcile(store, entry, false);
    } catch (error) {
      // A failed post-submit state update must not trigger a second submission.
      if (error?.code === 'CONFLICT') return summary(value, 'conflict');
      return summary(entry.value, 'pending', 'UNAVAILABLE');
    }
  }

  async function reconcile(store, entry, retry) {
    const { value } = entry;
    const { owner, id, action } = value.record.body;
    const state = await target.inspect(owner, id);
    if (state.status === 'unknown') return summary(value, 'pending', 'UNAVAILABLE');
    check(same(await store.load(id), entry), 'CONFLICT');
    if (value.status === 'conflict') return conflict(store, entry, state.record);
    if (state.status === 'withdrawn' && !same(state.record, value.record)) {
      return conflict(store, entry, state.record);
    }
    if (!await store.compatible(value.record)) return summary(value, 'conflict');

    if (same(state.record, value.record)) {
      const status = action === 'withdraw' ? 'withdrawn' : 'published';
      if (value.status === status) return summary(value);
      const saved = await store.save(entry, { ...value, status });
      return summary(saved.value);
    }
    const competingBase = value.base && state.record
      && state.record.body.version === value.base.body.version && !same(state.record, value.base);
    if (competingBase || state.status === 'conflict' || state.status === 'expired'
        || (state.record && state.record.body.version >= value.record.body.version)) {
      return conflict(store, entry, state.record);
    }
    if (value.status !== 'pending' || value.acknowledged || !fitsPrior(value, state)) {
      return summary(value, 'pending', 'UNVERIFIED');
    }
    if (!withinAuthorization(value)) return summary(value, 'pending', 'AUTH_EXPIRED');
    if (value.retried) return summary(value, 'pending', 'RETRY_USED');
    if (!retry) return summary(value, 'pending', 'NOT_OBSERVED');
    if (!target.available || !supports(host, 'sign')) return summary(value, 'pending', 'READ_ONLY');

    checkContact(value.record.body.contact);
    // Reserve the only explicit retransmission durably before using it.
    const reserved = await store.save(entry, { ...value, retried: true });
    return dispatch(store, reserved);
  }

  async function begin(action, id, input) {
    check(isId(id));
    const fresh = action === 'publish';
    const withdrawing = action === 'withdraw';
    const draft = withdrawing ? null : copyDraft(input);
    const unsigned = { status: 'draft', action, id, ...site, draft };
    if (!target.available || typeof confirm !== 'function'
        || !supports(host, 'identity', 'get', 'put', 'sign')) return unsigned;
    let owner = await identity(host);
    if (!owner && !fresh) fail('IDENTITY_UNKNOWN');
    if (!owner && !supports(host, 'ensureOwner')) return unsigned;
    let store = journal(host, target, owner);
    let entry = await store.load(id);
    const old = entry?.value;
    const changed = { status: 'conflict', ...site, id };
    if (fresh && entry) return changed;
    let base = null;
    if (!fresh) {
      if (old?.status === 'pending' && (!withdrawing
          || (old.record.body.action === 'withdraw' && !old.retried && withinAuthorization(old)))) {
        return summary(old);
      }
      if (old?.status === 'withdrawn') return changed;
      const state = await target.inspect(owner, id);
      if (state.status === 'unknown') fail('UNAVAILABLE');
      if (!withdrawing && state.status === 'active' && !await store.compatible(state.record)) {
        return changed;
      }
      if (state.status !== 'active' || !usableBase(old, state.record, withdrawing)) {
        if (!entry || state.status === 'missing') return changed;
        return conflict(store, entry, state.record);
      }
      // The withdrawal preview can be declined. Remember an already visible
      // edit now so a later stale read cannot unlock its retry again.
      if (old?.status === 'pending' && same(state.record, old.record)) {
        entry = await store.save(entry, { ...old, status: 'published' });
      }
      base = state.record;
    }

    const version = (base?.body.version ?? 0) + 1;
    check(Number.isSafeInteger(version), 'CAPACITY');
    const issuedAt = Date.now();
    const until = deadline(issuedAt, draft, base);
    if (issuedAt >= until) return { ...unsigned, reason: 'EXPIRED' };
    checkContact(draft?.contact);
    const preview = previewOf({ action, target, owner, id, version, draft, base, until });
    if (old?.status === 'pending') {
      preview.pendingVersion = old.record.body.version;
      preview.pendingNotice = 'An earlier action is pending verification. Confirming withdrawal keeps its signed '
        + 'record and prevents further retries of that action.';
    }
    if (!await ask(preview)) return { status: 'cancelled', ...site, id };

    const authorization = { issuedAt, until };
    check(withinAuthorization(authorization), 'AUTH_EXPIRED');
    check(await identity(host) === owner, 'IDENTITY_CHANGED');
    if (!owner) {
      owner = await host.ensureOwner();
      check(isOwner(owner) && await identity(host) === owner, 'IDENTITY_CHANGED');
      store = journal(host, target, owner);
    }
    if (base) {
      const latest = await target.inspect(owner, id);
      if (latest.status === 'unknown') fail('UNAVAILABLE');
      if (!same(latest.record, base)) {
        if (!entry || latest.status === 'missing') return changed;
        return conflict(store, entry, latest.record);
      }
      if (!withdrawing && !await store.compatible(base)) return changed;
    }
    check(same(await store.load(id), entry), 'CONFLICT');
    target.pinned();
    check(withinAuthorization(authorization) && (!base || current(base)), 'AUTH_EXPIRED');
    checkContact(draft?.contact);
    const body = {
      ...draft, action: withdrawing ? 'withdraw' : 'publish', owner, id, version,
      ...(pair && { pair }),
    };
    const record = signed(await host.sign(structuredClone(body)), owner, id, pair);
    check(same(record.body, body), 'INVALID_RECORD');
    target.pinned();
    check(withinAuthorization(authorization), 'AUTH_EXPIRED');
    checkContact(draft?.contact);
    const pending = nextOperation(target, record, base, issuedAt, until, old);
    return dispatch(store, await store.save(entry, pending));
  }

  async function resume(id, options) {
    check(isId(id));
    const retry = retryOption(options);
    check(supports(host, 'identity', 'get', 'put'), 'IDENTITY_UNKNOWN');
    const owner = await identity(host);
    check(owner, 'IDENTITY_UNKNOWN');
    const store = journal(host, target, owner);
    const entry = await store.load(id);
    check(entry, 'NOT_FOUND');
    return reconcile(store, entry, retry);
  }

  async function list() {
    if (!host) return [];
    const owner = await identity(host);
    return owner ? journal(host, target, owner).list() : [];
  }

  return Object.freeze({
    publish(draft) {
      const id = randomUUID();
      return run(id, () => begin('publish', id, draft));
    },
    edit: (id, draft) => run(id, () => begin('edit', id, draft)),
    withdraw: id => run(id, () => begin('withdraw', id)),
    resume: (id, options = {}) => run(id, () => resume(id, options)),
    list: () => run(undefined, list),
  });
}
