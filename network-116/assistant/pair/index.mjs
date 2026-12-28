// Two independent endpoints, one read policy. Only the selected endpoint sees a query.
import { types } from 'node:util';
import { isOwner, isId, pairId } from '../../core/index.mjs';
import { connectPairNode } from '../connection/index.mjs';
import { boundedCalls, createHistory, createLookup, list, plain } from '../finder/index.mjs';

function fail(code = 'INVALID_INPUT') {
  throw Object.assign(new Error(code), { code });
}

function property(channel, key) {
  if (!channel || typeof channel !== 'object' || types.isProxy(channel)) fail();
  return Object.getOwnPropertyDescriptor(channel, key)?.value;
}

function source(channel) {
  const node = property(channel, 'node');
  const peer = property(channel, 'peer');
  const pair = pairId(node, peer);
  if (property(channel, 'pair') !== pair || typeof property(channel, 'read') !== 'function') fail();
  return { node, peer, pair };
}

export async function connectPair(entry, options) {
  if (!plain(options, ['allowPeer']) || typeof options.allowPeer !== 'function') fail();
  const { allowPeer } = options;
  const local = await connectPairNode(entry);
  const { peer, node, pair } = source(local);
  let permitted;
  try {
    permitted = await allowPeer(peer, node);
  } catch {
    fail('FORBIDDEN');
  }
  if (permitted !== true) fail('FORBIDDEN');
  const remote = await connectPairNode(peer + '/');
  if (remote.node !== peer || remote.peer !== node || remote.pair !== pair) fail('UNAVAILABLE');
  return Object.freeze({ local, remote });
}

// Persist evidence across find/checkPair and both orientations of these channels.
// Neither endpoint nor any content is rooted here after a host drops its channels.
const sessions = new WeakMap();

function session(options, heads, retainBlocks = false) {
  if (!plain(options, ['local', 'remote'])) fail();
  const { local, remote } = options;
  const first = source(local);
  const other = source(remote);
  if (first.node !== other.peer || first.peer !== other.node || first.pair !== other.pair) fail();
  const existing = sessions.get(local)?.get(remote);
  if (existing) {
    if (!existing.pinned()) fail('UNAVAILABLE');
    return existing;
  }

  const { node, peer, pair } = first;
  const pinned = () => property(local, 'node') === node && property(local, 'peer') === peer
    && property(remote, 'node') === peer && property(remote, 'peer') === node
    && property(local, 'pair') === pair && property(remote, 'pair') === pair;
  const history = createHistory(pair, heads);
  // A later proof must not revive a known conflict or expiry. Capture the
  // particular version before the request, never a newer concurrent edition.
  if (retainBlocks) history.beforeRead = history.known;
  const left = boundedCalls(local, node, pinned);
  const right = boundedCalls(remote, peer, pinned);
  const batch = [local, remote].every(channel => typeof property(channel, 'readBatch') === 'function');

  function bind(from, to, at, call) {
    if (!sessions.has(from)) sessions.set(from, new WeakMap());
    sessions.get(from).set(to, {
      node: at, pinned, history, left, right, batch,
      search: (query, deadline, report) => call('search', query, deadline, report),
    });
  }
  bind(local, remote, node, left);
  bind(remote, local, peer, right);
  return sessions.get(local).get(remote);
}

// Process each endpoint as it arrives. A failed peer cannot erase a signed
// withdrawal, conflict or higher version already seen on this side.
function state({ status, record }, key, history, report, prior) {
  if (record === null && ['missing', 'conflict', 'expired'].includes(status)) {
    if (prior && !prior.withdrawn && status !== 'missing') prior.blocked = status;
    return { status };
  }
  if (status !== 'active' && status !== 'withdrawn') return null;
  const signed = history.inspectRead(record, key, report);
  if (!signed || (signed.action === 'withdraw') !== (status === 'withdrawn')) return null;
  return signed.item ? { status, item: signed.item } : { status: 'unverified' };
}

async function readOne(call, key, history, deadline, report) {
  const prior = history.beforeRead?.(key);
  const reply = await call('read', { ...key }, deadline, report);
  if (!plain(reply, ['scope', 'status', 'record']) || reply.scope !== 'local') return null;
  const result = state(reply, key, history, report, prior);
  if (!result && ['active', 'withdrawn'].includes(reply.status)) return { status: 'unverified' };
  return result;
}

async function readRows(call, keys, history, deadline, report) {
  const prior = history.beforeRead && keys.map(history.beforeRead);
  const reply = await call('readBatch', { keys: keys.map(key => ({ ...key })) }, deadline, report);
  if (!plain(reply, ['scope', 'items']) || reply.scope !== 'local'
      || !list(reply.items, keys.length) || reply.items.length !== keys.length) return null;
  const rows = keys.map((key, index) => {
    const row = reply.items[index];
    if (!plain(row, ['owner', 'id', 'status', 'record'])
        || row.owner !== key.owner || row.id !== key.id) return null;
    return state(row, key, history, report, prior?.[index]);
  });
  return rows.every(Boolean) ? rows : null;
}

// Single and batched reads share exactly the same two-source decision.
function decide({ history, pinned }, key, a, b) {
  if (!pinned()) return { status: 'unverified', failed: true };
  const head = history.known(key);
  const identical = a?.item && b?.item && a.item.record.signature === b.item.record.signature;
  if (head?.withdrawn || a?.status === 'withdrawn' || b?.status === 'withdrawn') {
    const both = identical && a.status === 'withdrawn' && b.status === 'withdrawn';
    return { status: 'withdrawn', item: both ? a.item : null };
  }
  if (identical && history.current(a.item) && history.current(b.item)) {
    return { status: 'active', item: a.item };
  }
  if (head?.blocked) return { status: head.blocked };
  if (a && a.status === b?.status && !a.item && (!head || a.status !== 'missing')) {
    return { status: a.status };
  }
  return { status: 'unverified', failed: !a || !b };
}

async function checkPairAt(context, key, deadline = Infinity, report) {
  const { history, left, right } = context;
  const [a, b] = await Promise.all([
    readOne(left, key, history, deadline, report),
    readOne(right, key, history, deadline, report),
  ]);
  return decide(context, key, a, b);
}

function keyOf({ record: { body: { owner, id } } }) {
  return { owner, id };
}

function hit(result) {
  return { failed: result.failed, item: result.status === 'active' ? result.item : null };
}

async function checkBatch(context, candidates, deadline, report) {
  const { history, left, right } = context;
  const keys = candidates.map(keyOf);
  const [a, b] = await Promise.all([
    readRows(left, keys, history, deadline, report),
    readRows(right, keys, history, deadline, report),
  ]);
  if (!a || !b) return keys.map(() => ({ failed: true, item: null }));
  return keys.map((key, i) => hit(decide(context, key, a[i], b[i])));
}

export async function checkPair(options, key) {
  if (!plain(key, ['owner', 'id']) || !isOwner(key.owner) || !isId(key.id)) fail();
  const context = session(options);
  const requested = { owner: key.owner, id: key.id };
  const { status, item } = await checkPairAt(context, requested);
  // A concurrent operation may have invalidated the result while resuming.
  if (status === 'active' && !context.history.current(item)) {
    const head = context.history.known(requested);
    const changed = head.withdrawn ? 'withdrawn' : head.blocked || 'unverified';
    return { status: changed, record: null, confirmed: false };
  }
  return { status, record: item?.record ?? null, confirmed: Boolean(item) };
}

export function createPairFinder(options) {
  return createLookup(pairReader(options));
}

export function pairReader(options, heads, retainBlocks) {
  const context = session(options, heads, retainBlocks);
  if (typeof property(options.local, 'search') !== 'function') fail();
  return {
    node: context.node,
    scope: 'pair',
    history: context.history,
    search: context.search,
    readBatch: context.batch ? (items, deadline, report) => checkBatch(context, items, deadline, report) : null,
    async read(candidate, deadline, report) {
      return hit(await checkPairAt(context, keyOf(candidate), deadline, report));
    },
  };
}
