// One durable G7 view per approved pair. Only the independent pollers talk to
// witnesses. A lookup routes by the author's signed pair, never by a hint.
import { hash } from 'node:crypto';
import timers from 'node:timers/promises';
import { createDisplayTree } from '../core/display.mjs';
import { toHead } from '../core/index.mjs';
import { check } from './feed-store.mjs';
import { displayBindings, openSubscription } from './feed.mjs';

const digest = value => hash('sha256', value, 'base64url');
const totalNodes = 2_100_000;

function createView(maxNodes) {
  let tree = createDisplayTree({ maxNodes });
  let seal = null;

  function load(items) {
    try {
      tree.load(items);
    } catch (error) {
      if (error.code !== 'CAPACITY') throw error;
      // Keep the veto lookup available even when the tree cannot fit.
      tree = null;
    }
  }

  function apply(page, signed) {
    seal = null;
    if (page.reset) tree = createDisplayTree({ maxNodes });
    if (!tree) return;
    try {
      for (const item of page.items) tree.set(item);
    } catch (error) {
      // The transaction has committed. Never use a half-updated tree or
      // rebuild it once per poll. Reopen from disk or await a fresh snapshot.
      tree = null;
      throw error;
    }
    if (!signed) return;
    check(signed.body.root === tree.root(), 'CONFLICT');
    // readDisplayFeed verified the pin, signature, time and exact page tip.
    seal = Object.freeze({ body: Object.freeze(signed.body), signature: signed.signature });
  }

  function path(seq) {
    if (!seal) return null;
    const siblings = tree.path(seq);
    return siblings ? { seal, seq, siblings } : null;
  }

  return { load, apply, path, get available() { return tree !== null; } };
}

async function poll(group, signal, counts) {
  let backoff = 0;
  let quickUntil = 0;
  while (!signal.aborted) {
    let wait;
    // A disk checkpoint, a stale lease or a partial rebuild cannot arm a
    // fresh window. A failed step invalidates the old lease immediately.
    const wasReady = group.state === 'ready' && group.view.available
      && group.subscription.status().ready;
    try {
      counts.polls++;
      const state = await group.subscription.step();
      group.state = state.ready ? 'ready' : 'catchingUp';
      wait = state.ready ? 10_000 : 250;
      quickUntil = 0;
      if (state.ready && group.view.available) backoff = 0;
    } catch (error) {
      counts.failures++;
      group.state = 'failed';
      const now = performance.now();
      if (!error.disconnected) quickUntil = 0;
      else if (wasReady) quickUntil = now + 90_000;
      // Continue advancing the conservative delay even while capping the
      // actual sleep. On expiry or refusal the full delay applies at once.
      backoff = Math.min(30_000, backoff ? backoff * 2 : 1000);
      wait = now < quickUntil ? Math.min(5000, backoff) : backoff;
    }
    if (!signal.aborted) {
      try {
        await timers.setTimeout(wait, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }
}

function lookup(groups, running, record) {
  let head;
  try {
    head = toHead(record);
  } catch {
    return null;
  }
  const group = groups.get(head.pair);
  if (!group || head.action !== 'publish') return null;
  const token = digest(JSON.stringify([head.pair, head.owner, head.id]));
  // A veto survives expiry of the lease, failed polls, restarts and reset.
  // Check it before deciding whether a missing proof permits live fallback.
  let evidence;
  try {
    evidence = group.subscription.evidence(token);
  } catch {
    return false;
  }
  const { item, ready, floor } = evidence;
  if (!item) return null;
  if (item.kind !== 'confirmed' || item.fingerprint !== digest(head.signature)
      || item.expiresAt !== head.expiresAt
      || (item.expiresAt !== null && floor >= item.expiresAt)) return false;
  if (!running || !ready) return null;
  return group.view.path(item.seq);
}

export function openDisplays(groups) {
  const bindings = displayBindings(groups);
  const maxNodes = Math.floor(totalNodes / bindings.length);
  const byPair = new Map();
  // A later open failure must release earlier databases, without deleting
  // them or starting any pollers. Cold loads are intentionally sequential.
  using opening = new DisposableStack();
  for (const options of bindings) {
    const view = createView(maxNodes);
    const subscription = openSubscription(options, view);
    opening.defer(subscription.close);
    byPair.set(subscription.pin.pair, { subscription, view, state: 'catchingUp' });
  }
  const stores = opening.move();
  const counts = { groups: byPair.size, polls: 0, failures: 0, proved: 0, blocked: 0, missing: 0 };
  let lifecycle = 'open';

  function proof(record) {
    if (lifecycle === 'closed') return null;
    const result = lookup(byPair, lifecycle === 'running', record);
    if (result === false) counts.blocked++;
    else if (result === null) counts.missing++;
    else counts.proved++;
    return result;
  }

  function stats() {
    const summary = { ...counts, ready: 0, catchingUp: 0, failed: 0 };
    if (lifecycle === 'running') {
      for (const { subscription, view, state } of byPair.values()) {
        if (!view.available || state === 'failed') summary.failed++;
        else if (state === 'catchingUp') summary.catchingUp++;
        else if (subscription.status().ready) summary.ready++;
        else summary.failed++;
      }
    }
    return summary;
  }

  function start() {
    check(lifecycle !== 'closed');
    check(lifecycle === 'open', 'CONFLICT');
    lifecycle = 'running';
    const control = new AbortController();
    const tasks = Array.from(byPair.values(), group => poll(group, control.signal, counts));
    const done = Promise.allSettled(tasks);
    return Object.freeze({
      async stop() {
        if (lifecycle === 'running') {
          lifecycle = 'stopping';
          control.abort();
        }
        const results = await done;
        if (lifecycle === 'stopping') lifecycle = 'stopped';
        check(results.every(result => result.status === 'fulfilled'));
      },
    });
  }

  function close() {
    if (lifecycle === 'closed') return;
    check(lifecycle === 'open' || lifecycle === 'stopped', 'CONFLICT');
    lifecycle = 'closed';
    byPair.clear();
    stores.dispose();
  }

  return Object.freeze({ proof, start, close, stats });
}

export function openDisplay(options) {
  const { path, mode, pin } = options ?? {};
  const { proof, start, close } = openDisplays([{ path, mode, pin }]);
  return Object.freeze({ proof, start, close });
}
