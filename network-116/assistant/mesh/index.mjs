import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { verifyPost } from '../../core/index.mjs';
import {
  boundedCalls, continuations, createHistory, createLookup, maxFindMs, plain,
} from '../finder/index.mjs';
import { pairReader } from '../pair/index.mjs';
import { peopleReader } from '../people/index.mjs';
import { discovery, ensure, routingPolicy } from './discovery.mjs';
import { displayPolicy } from './display.mjs';
import { displayReader, witnessPolicy } from './witness.mjs';

// Only configured origins can be chosen. Both names of a pair share one
// chance, even if one is unreachable. A zero on either name pauses the pair.
function choose(sites, weights, eligible = () => true) {
  const choices = new Map();
  let total = 0;
  for (const [node, weight] of weights) {
    const site = sites.get(node);
    if (!site?.current()) continue;
    const { pair, peer } = site.channel;
    const key = pair ?? node;
    const share = Math.min(weight, weights.get(peer) ?? weight);
    if (!share || choices.has(key) || !eligible(site)) continue;
    total += share;
    choices.set(key, { site, end: total });
  }
  if (!total) return null;
  const ticket = crypto.randomInt(total);
  for (const { site, end } of choices.values()) if (ticket < end) return site;
}

function reciprocalGroups(sites, heads, proofs) {
  const groups = new Map();
  for (const first of sites.values()) {
    const { node, peer, pair } = first.channel;
    if (!pair || groups.has(pair)) continue;
    const other = sites.get(peer);
    if (!other || other.card.peer !== node || other.channel.pair !== pair) continue;
    const sources = Object.freeze({ local: first.channel, remote: other.channel });
    const current = () => first.current() && other.current();
    const mail = first.card.mailKey && other.card.mailKey && first.card.mailKey !== other.card.mailKey;
    // Register shared high-water evidence before a caller can obtain channels
    // for checkPair, a publisher, or a new private conversation.
    groups.set(pair, { sources, current, mail, reader: pairReader(sources, heads, proofs?.has(pair)) });
  }
  return groups;
}

function view(sites, prior, heads, attempts, routing, checks, offline, proofs) {
  const groups = reciprocalGroups(sites, heads, proofs);
  const display = new Map();
  for (const [pair, check] of checks) {
    display.set(pair, displayReader({ pair, check, sites, group: groups.get(pair), heads, offline }));
  }
  const readerFor = pair => display.get(pair) ?? groups.get(pair)?.reader;
  const known = pair => readerFor(pair)?.history ?? createHistory(pair, heads);
  const history = {
    observe(record, expected, report) {
      const pair = record?.body?.pair;
      if (typeof pair !== 'string') return null;
      // Even a temporarily unreachable group can supply a signed higher
      // version. Remember it even if no verification route is available.
      const item = known(pair).observe(record, expected, report);
      const offer = proofs?.offer(record);
      if (item && offer !== undefined) item.display = offer;
      return item;
    },
    canRead(item) {
      if (item.display !== undefined) return history.current(item);
      const pair = item.record.body.pair;
      return display.get(pair)?.history.current(item) ?? history.current(item);
    },
    current(item) {
      const pair = item.record.body.pair;
      if (item.display !== undefined) {
        return known(pair).current(item) && selected.current() && proofs.current(pair, item.display);
      }
      if (item.witnessed) return display.get(pair)?.history.current(item);
      const group = groups.get(pair);
      return group?.current() && group.reader.history.current(item);
    },
  };

  async function read(candidate, deadline, report) {
    if (candidate.display !== undefined) {
      return { failed: false, item: history.current(candidate) ? candidate : null };
    }
    const source = readerFor(candidate.record.body.pair);
    if (!source || !history.canRead(candidate)) return { failed: true, item: null };
    const { failed, item } = await source.read(candidate, deadline, report);
    const exact = item && item.head === candidate.head && item.record.signature === candidate.record.signature;
    return { failed, item: exact && history.current(item) ? item : null };
  }

  async function resolve(record) {
    const body = verifyPost(record);
    const candidate = history.observe({ body, signature: record.signature });
    ensure(candidate, 'INVALID_RECORD');
    const group = groups.get(candidate.record.body.pair);
    ensure(group?.current());
    // A display-only witness never selects, resolves or authorizes contact.
    const { item } = await group.reader.read(candidate, performance.now() + maxFindMs);
    ensure(item && item.head === candidate.head && item.record.signature === candidate.record.signature
      && history.current(item));
    return group.sources;
  }

  // Pausing all new queries must not prevent resolving an existing original.
  const base = { sites, groups, resolve, routing };
  const selected = routing ? choose(sites, routing.search) : sites.values().next().value;
  if (!selected) return { ...base, node: null };
  const { node, epoch } = selected.card;
  const call = boundedCalls(selected.channel, node, selected.current);
  const reader = {
    node, scope: 'mesh', history, read,
    batchFor: pair => readerFor(pair)?.readBatch,
    search: (query, deadline, report) => proofs && selected.channel.display === 1
      ? proofs.search(call, query, deadline, report)
      : call('meshSearch', query, deadline, report),
  };
  const cursors = prior?.node === node && prior.epoch === epoch ? prior.cursors : continuations();
  const people = peopleReader(reader, epoch, selected.current, attempts);
  const posts = createLookup(reader, cursors);
  return { ...base, node, epoch, cursors, find: people.find, lookup: posts.find };
}

export async function joinNetwork(entry, options) {
  const { explore, confirm, routing, allowed, offline } = discovery(entry, options);
  const checks = witnessPolicy(options, allowed);
  const proofs = displayPolicy(options);
  let policy = routing;
  const heads = new Map();
  const attempts = new Map();
  let active;
  let refreshing;

  async function refresh(update) {
    if (update !== undefined) {
      ensure(plain(update, ['routing']), 'INVALID_INPUT');
      ensure(!refreshing, 'CONFLICT');
      policy = routingPolicy(update.routing);
    }
    if (!refreshing) {
      refreshing = explore(active?.node, policy).then(sites => {
        active = sites.size ? view(sites, active, heads, attempts, policy, checks, offline, proofs) : null;
        ensure(active);
        return network;
      }).finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function select(options = {}) {
    ensure(plain(options, ['mail'], []) && (!Object.hasOwn(options, 'mail')
      || typeof options.mail === 'boolean'), 'INVALID_INPUT');
    const needMail = options.mail === true;
    const snapshot = active;
    ensure(snapshot);
    const deadline = performance.now() + maxFindMs;
    const usable = group => group?.current() && (!needMail || group.mail);
    let selected;
    if (snapshot.routing) {
      selected = choose(snapshot.sites, snapshot.routing.groups,
        site => usable(snapshot.groups.get(site.channel.pair)));
      ensure(selected);
    }
    // A routed operation checks just the selected group. Do not silently
    // retry a failed confirmation at another group. Keep legacy order otherwise.
    const candidates = selected ? [snapshot.groups.get(selected.channel.pair)] : snapshot.groups.values();
    for (const group of candidates) {
      if (!usable(group)) continue;
      const { local, remote } = group.sources;
      const reachable = await Promise.all([confirm(local.node, deadline), confirm(remote.node, deadline)]);
      ensure(active === snapshot && performance.now() < deadline);
      if (!reachable.every(Boolean) || !group.current()) continue;
      if (selected?.channel === remote) return Object.freeze({ local: remote, remote: local });
      return group.sources;
    }
    ensure(false);
  }

  async function query(method, input) {
    const snapshot = active;
    ensure(snapshot?.node);
    const result = await snapshot[method](input);
    // Never replay a search on a newly selected audience. The caller sees the
    // origin actually queried and decides whether to ask another index.
    return { ...result, coverage: 'local' };
  }

  const network = Object.freeze({
    get node() { return active?.node ?? null; },
    refresh, select,
    async resolve(record) {
      ensure(active);
      return active.resolve(record);
    },
    find: input => query('find', input),
    lookup: input => query('lookup', input),
  });
  return refresh();
}
