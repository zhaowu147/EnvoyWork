// Operator-only subscription. A complete feed never authorizes a user action.
import { types } from 'node:util';
import { copyFields, digestString, field, isOwner, origin } from '../core/wire.mjs';
import { FeedInterruption, readDisplayFeed, readFeed } from '../transport/feed.mjs';
import { check, openReplicaStore, replicaPath } from './feed-store.mjs';

const codes = new Set(['INVALID_INPUT', 'CAPACITY', 'UNAVAILABLE', 'CONFLICT']);

function failure(error) {
  const code = codes.has(error?.code) ? error.code : 'UNAVAILABLE';
  return Object.assign(new Error(code), { code });
}

function binding(input) {
  try {
    const pin = copyFields(input, ['node', 'pair', 'stamp', 'key']);
    check(origin(pin.node) && digestString(pin.pair) && isOwner(pin.key)
      && typeof pin.stamp === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(pin.stamp));
    return Object.freeze(pin);
  } catch {
    throw failure({ code: 'INVALID_INPUT' });
  }
}

// Validate and copy the complete set before creating even the first file.
// The operator CLI additionally checks locks and non-subscription stores.
export function displayBindings(groups) {
  try {
    check(!types.isProxy(groups) && Array.isArray(groups) && groups.length >= 1 && groups.length <= 8
      && Object.getPrototypeOf(groups) === Array.prototype && Reflect.ownKeys(groups).length === groups.length + 1);
    const bindings = [];
    for (let i = 0; i < groups.length; i++) {
      const input = copyFields(field(groups, i), ['mode', 'path', 'pin']);
      const path = replicaPath(input.path, input.mode);
      const pin = binding(input.pin);
      check(!/\.116-lock$/i.test(path) && !bindings.some(group =>
        group.path === path || group.pin.pair === pin.pair || group.pin.node === pin.node));
      bindings.push({ mode: input.mode, path, pin });
    }
    return bindings;
  } catch {
    throw failure({ code: 'INVALID_INPUT' });
  }
}

function subscription(store, pin, display) {
  let closed = false;
  let busy = false;
  // A prior process's timestamp is evidence, never a fresh lease.
  let verified = false;
  let floor = store.progress.clockFloor;
  let high = store.progress.tip;
  let expires = 0;

  function clock() {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now <= 0 || now < floor) {
      verified = false;
      return null;
    }
    floor = now;
    return now;
  }

  function status() {
    const { after, phase, issued } = store.progress;
    const until = issued ? issued + 30_000 : 0;
    const now = clock();
    if (closed || now === null || now >= until || performance.now() >= expires) verified = false;
    if (verified) {
      try {
        store.checkFile();
      } catch {
        verified = false;
      }
    }
    const ready = verified && phase === 'delta' && after === high;
    return { after, tip: high, ready, until };
  }

  async function step() {
    if (closed || busy) throw failure({ code: busy ? 'CONFLICT' : 'UNAVAILABLE' });
    busy = true;
    try {
      const deadline = performance.now() + 5000;
      check(clock() !== null);
      store.checkFile();
      const { phase, cursor, base } = store.progress;
      const snapshot = phase === 'snapshot';
      const position = {
        mode: snapshot ? 'snapshot' : 'delta',
        after: cursor,
        base: snapshot ? base : 0,
      };
      const { page, seal } = display
        ? await readDisplayFeed(pin, position, deadline)
        : { page: await readFeed(pin, position, deadline) };

      // readFeed has already authenticated the exact challenge and whole page.
      // Invalidate before any fallible local work, including saving a new tip.
      verified = false;
      check(page.tip >= high, 'CONFLICT');
      high = page.tip;
      store.remember(high, seal?.body.root);
      function verifyTime() {
        const now = clock();
        check(now !== null && page.at <= now + 2000 && now < page.until && performance.now() < deadline);
        return now;
      }
      const start = performance.now();
      const remaining = page.until - verifyTime();
      store.apply(page, verifyTime);
      // Only a committed page may change the in-memory tree. A later failure
      // still leaves the durable progress and vetoes visible to the next step.
      display?.apply(page, seal);
      verifyTime();
      expires = start + remaining;
      verified = true;
      return status();
    } catch (error) {
      verified = false;
      const problem = failure(error);
      if (display && error instanceof FeedInterruption) problem.disconnected = true;
      throw problem;
    } finally {
      busy = false;
    }
  }

  function lookup(token) {
    if (!digestString(token) || !status().ready) return null;
    try {
      const item = store.lookup(token);
      if (!item || !status().ready || (item.expiresAt !== null && floor >= item.expiresAt)) return null;
      return item;
    } catch {
      verified = false;
      return null;
    }
  }

  function close() {
    if (closed) return;
    if (busy) throw failure({ code: 'CONFLICT' });
    verified = false;
    try {
      store.close(floor);
    } catch (error) {
      throw failure(error);
    } finally {
      closed = true;
    }
  }

  if (display) {
    display.load(store.confirmed());
    function evidence(token) {
      const item = store.latest(token);
      const { ready } = status();
      return { item, ready, floor };
    }
    return Object.freeze({ step, status, evidence, pin, close });
  }
  return Object.freeze({ step, status, lookup, close });
}

// Internal integration point. The public G6 entry always uses v8 and never
// exposes unverified rows. Only the local display view uses them for vetoes.
export function openSubscription(options, display) {
  let store;
  try {
    const { path, mode, pin } = options ?? {};
    const fixed = binding(pin);
    store = openReplicaStore(path, mode, fixed, Boolean(display));
    return subscription(store, fixed, display);
  } catch (error) {
    store?.close(store.progress.clockFloor);
    throw failure(error);
  }
}

export function openFeedReplica(options) {
  return openSubscription(options);
}
