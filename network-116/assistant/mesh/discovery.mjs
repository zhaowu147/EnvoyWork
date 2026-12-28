import { performance } from 'node:perf_hooks';
import { pairId } from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { origin } from '../../core/wire.mjs';
import { connectMeshNode } from '../connection/index.mjs';
import { callWithDeadline, list, plain, withDeadline } from '../finder/index.mjs';

const maxSites = 32;
const width = 4;
const discoveryMs = 12_000;

export function ensure(ok, code = 'UNAVAILABLE') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

// A seed may be a full assistant entry. Never normalize an arbitrary path,
// credentials or a query into a different address before asking the host.
function hint(url) {
  ensure(typeof url === 'string' && url.length <= 1024, 'INVALID_INPUT');
  const node = URL.parse(url)?.origin;
  ensure(origin(node) && ['', '/', '/agent/v1/SKILL.md', '/mcp'].some(end => url === node + end),
    'INVALID_INPUT');
  return { node, url };
}

// Copy the host's two independent allowlists before any asynchronous work.
// Missing purposes in an explicit policy have no recipients.
export function routingPolicy(input) {
  ensure(plain(input, ['search', 'groups'], []), 'INVALID_INPUT');
  function weights(name) {
    const rows = Object.hasOwn(input, name) ? input[name] : [];
    ensure(list(rows, 8), 'INVALID_INPUT');
    const result = new Map();
    for (const row of rows) {
      ensure(plain(row, ['node', 'weight']) && origin(row.node) && !result.has(row.node)
        && Number.isInteger(row.weight) && row.weight >= 0 && row.weight <= 1000, 'INVALID_INPUT');
      result.set(row.node, row.weight);
    }
    return result;
  }
  return { search: weights('search'), groups: weights('groups') };
}

async function within(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(resolve, Math.max(0, ms), null);
    })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function credentials(channel, node) {
  const card = verifyCard(channel.card, node);
  ensure(channel.node === node && (channel.peer ?? null) === card.peer
    && (channel.mailKey ?? null) === card.mailKey && channel.meshEpoch === card.epoch
    && Boolean(card.mailKey) === (typeof channel.mail === 'function')
    && typeof channel.meshSearch === 'function' && typeof channel.read === 'function');
  const pair = card.peer === null ? undefined : pairId(node, card.peer);
  ensure(channel.pair === pair);
  return card;
}

export function discovery(entry, options) {
  ensure(plain(options, ['allowNode', 'alternatives', 'routing', 'witnesses', 'displays'], ['allowNode']), 'INVALID_INPUT');
  const { allowNode, alternatives = [] } = options;
  ensure(typeof allowNode === 'function' && list(alternatives, maxSites - 1), 'INVALID_INPUT');
  const routing = Object.hasOwn(options, 'routing') ? routingPolicy(options.routing) : null;
  const seeds = [hint(entry), ...alternatives.map(hint)];
  const pins = new Map();
  const opening = new Map();
  let active = new Map();
  let pending = 0;

  // A timed-out host policy cannot authorize a late access. It retains its
  // slot until settlement, bounding outstanding callbacks across refreshes.
  async function allowed(node, deadline = Infinity) {
    const now = performance.now();
    const cutoff = Math.min(now + 1000, deadline);
    if (pending >= maxSites || cutoff <= now) return false;
    pending++;
    const answer = Promise.resolve().then(() => performance.now() < cutoff && allowNode(node))
      .finally(() => { pending--; });
    // A synchronous policy can finish after its timer should have fired.
    return await within(answer, cutoff - now) === true && performance.now() < cutoff;
  }

  async function probe(seed, deadline, onUnavailable) {
    if (!await allowed(seed.node, deadline) || performance.now() >= deadline) return null;
    if (!opening.has(seed.node)) {
      if (opening.size >= width) return null;
      const work = connectMeshNode(seed.url).finally(() => opening.delete(seed.node));
      opening.set(seed.node, work);
    }
    const attempt = opening.get(seed.node).catch(error => {
      if (error?.code === 'UNAVAILABLE') onUnavailable?.();
      return null;
    });
    const channel = await within(attempt, deadline - performance.now());
    if (!channel) return null;
    try {
      const card = credentials(channel, seed.node);
      const expires = performance.now() + (card.until - Date.now());
      return { seed, channel, card, expires };
    } catch {
      return null;
    }
  }

  // A damaged read and a disconnected origin can have the same failure code.
  // Recheck availability without replaying the read or changing any binding.
  // Denials, a live manifest, busy slots and a spent budget all fail closed.
  async function offline(node, deadline) {
    const known = active.get(node);
    if (!known?.current()) return false;
    let unavailable = false;
    await probe(pins.get(node).seed, deadline, () => { unavailable = true; });
    return unavailable && known.current() && performance.now() < deadline;
  }

  // Selection can happen long after bootstrap. Confirm liveness and the same
  // capabilities before returning an origin for a new post or mailbox.
  async function confirm(node, deadline) {
    const known = active.get(node);
    if (!known?.current()) return false;
    const fresh = await probe(pins.get(node).seed, deadline);
    if (!fresh || active.get(node) !== known || !known.current()) return false;
    if (!pin(fresh) || fresh.card.epoch !== known.card.epoch || fresh.card.mailKey !== known.card.mailKey) {
      active.delete(node);
      return false;
    }
    return true;
  }

  function pin({ seed, card }) {
    const previous = pins.get(card.node);
    if (previous) {
      if (previous.key !== card.key || previous.peer !== card.peer || card.at < previous.at) return false;
      // A signed pause permits public reads after explicit refresh. It never
      // unpins a mailbox, or authorizes adding one if none was first bound.
      if (card.mailKey !== null && card.mailKey !== previous.mailKey) return false;
    } else {
      if (pins.size >= maxSites) return false;
      for (const pin of pins.values()) if (pin.key === card.key) return false;
    }
    const { key, peer, at } = card;
    const mailKey = previous ? previous.mailKey : card.mailKey;
    pins.set(card.node, { seed, key, peer, mailKey, at });
    return true;
  }

  function protect({ channel, card, expires }) {
    const { node, until, at } = card;
    const prior = active.get(node);
    // A pause followed by recovery can reuse the same epoch and key. Keep
    // a generation per uninterrupted capability so old references stay dead.
    const generation = prior?.card.epoch === card.epoch && prior.card.mailKey === card.mailKey
      ? prior.generation : Symbol();
    const fresh = () => Date.now() >= at - 30_000 && Date.now() < until && performance.now() < expires;
    const current = () => fresh() && active.get(node)?.generation === generation;
    // This channel is never retargeted. Even an earlier selection handed to a
    // publisher or postbox must respect host revocation and card expiration.
    // Do not copy arbitrary channel methods: every new operation must opt in
    // to the same current-card and host permission checks.
    const guarded = {};
    for (const field of ['node', 'peer', 'pair', 'peopleEpoch', 'meshEpoch', 'mailKey', 'card', 'display']) {
      if (Object.hasOwn(channel, field)) guarded[field] = channel[field];
    }
    for (const action of ['meshSearch', 'read', 'readBatch', 'search', 'submit', 'mail']) {
      if (typeof channel[action] !== 'function') continue;
      guarded[action] = withDeadline(async (input, deadline) => {
        ensure(current() && await allowed(node, deadline) && performance.now() < deadline && current());
        // The host check spends part of the existing budget. Do not open
        // another timeout window when dispatching to the native connection.
        const reply = await callWithDeadline(channel, action, input, deadline);
        ensure(current());
        return reply;
      });
    }
    return { channel: Object.freeze(guarded), card, generation, fresh, current };
  }

  async function explore(preferred, policy) {
    const deadline = performance.now() + discoveryMs;
    const ready = [];
    const running = new Set();
    const visited = new Set();
    const queue = [];
    function add(seed) {
      if (!seed || visited.size >= maxSites || visited.has(seed.node)) return;
      visited.add(seed.node);
      queue.push({ seed, priority: visited.size });
    }
    add(pins.get(preferred)?.seed);
    for (const seed of seeds) add(seed);
    if (policy) {
      for (const weights of [policy.search, policy.groups]) {
        for (const [node, weight] of weights) if (weight) add(hint(node));
      }
    }
    for (const { seed } of pins.values()) add(seed);
    // Refill a free slot immediately. A silent neighbor must not hold up the
    // next hop of an unrelated branch. Priority decides which index is used,
    // independently of the order in which the initial handshakes finish.
    while (queue.length || running.size) {
      while (queue.length && running.size < width && performance.now() < deadline) {
        const { seed, priority } = queue.shift();
        const job = probe(seed, deadline).then(item => ({ job, priority, item }));
        running.add(job);
      }
      if (!running.size) break;
      const { job, priority, item } = await Promise.race(running);
      running.delete(job);
      if (!item || !pin(item)) continue;
      ready.push({ priority, site: protect(item) });
      const { peer, neighbors } = item.card;
      if (peer) add(hint(peer));
      for (const other of neighbors) add(hint(other));
    }
    const next = new Map();
    for (const { site } of ready.sort((a, b) => a.priority - b.priority)) {
      if (site.fresh()) next.set(site.card.node, site);
    }
    active = next;
    return next;
  }

  return { explore, confirm, routing, allowed, offline };
}
