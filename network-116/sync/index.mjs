// One receiver per local directory. The other operator runs its own receiver.
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises';
import { pairId } from '../core/index.mjs';
import { transport } from './wire.mjs';

const active = new WeakSet();
const batchLimit = 32;
const perTurn = 4;
const idleMs = 150;
const backlogMs = 75;

function check(valid, code = 'INVALID_BATCH') {
  if (!valid) throw Object.assign(new Error(code), { code });
}

function validEpoch(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
}

function object(value, size) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === size;
}

function validItem(item, lane, pair) {
  if (!object(item, 1)) return false;
  if (Object.hasOwn(item, 'record')) {
    const body = item.record?.body;
    return body?.pair === pair && body.action === (lane === 'withdraw' ? 'withdraw' : 'publish');
  }
  if (lane !== 'state') return false;
  if (Object.hasOwn(item, 'expired')) return item.expired?.pair === pair;
  return Array.isArray(item.conflict) && item.conflict.length === 2
    && item.conflict.every(head => head?.pair === pair);
}

export function validatePage(page, lane, after, pair, limit = batchLimit) {
  check(object(page, 5) && page.lane === lane && validEpoch(page.epoch)
    && Number.isSafeInteger(page.next) && typeof page.more === 'boolean'
    && Array.isArray(page.items) && page.items.length <= limit);
  check(page.items.length ? page.next > after : page.next === after && !page.more);
  // Shape and routing are checked before handing any entry to the directory.
  // Both merge paths independently verify signatures, digests, versions and expiry.
  check(page.items.every(item => validItem(item, lane, pair)));
}

function position(directory, lane) {
  const { epoch, after } = directory.progress(lane);
  check(Number.isSafeInteger(after) && after >= 0 && (epoch === null ? after === 0 : validEpoch(epoch)));
  return { epoch, after };
}

export function startSync({ directory, origin, peer } = {}) {
  const pair = pairId(origin, peer);
  check(directory && ['progress', 'checkpoint', 'merge'].every(key => typeof directory[key] === 'function'),
    'INVALID_INPUT');
  check(!active.has(directory), 'BUSY');
  const controller = new AbortController();
  const { signal } = controller;
  const client = transport(peer, signal);
  active.add(directory);

  const stats = {
    state: 'starting', requests: 0, batches: 0, items: 0, failures: 0, resets: 0,
  };

  function reset(lane, epoch) {
    directory.checkpoint({ lane, epoch, after: 0 });
    stats.resets++;
  }

  // A broken ordinary cursor must not prevent the next withdrawal check.
  function waitHint(epoch) {
    if (!epoch || stats.state !== 'waiting') return undefined;
    try {
      const state = position(directory, 'state');
      if (state.epoch === epoch) return { epoch, state: state.after };
    } catch {
      // The normal state pull below checks this again and applies backoff.
    }
    return undefined;
  }

  async function pull(lane, withdrawalEpoch) {
    let { epoch, after } = position(directory, lane);
    if (withdrawalEpoch && epoch && withdrawalEpoch !== epoch) {
      reset(lane, withdrawalEpoch);
      epoch = withdrawalEpoch;
      after = 0;
    }

    const wait = lane === 'withdraw' ? waitHint(epoch) : undefined;
    stats.requests++;
    const page = await client.request(lane, after, batchLimit, wait);
    signal.throwIfAborted();
    validatePage(page, lane, after, pair);
    if (withdrawalEpoch && page.epoch !== withdrawalEpoch) {
      // The remote database changed between requests. Its withdrawals take priority.
      throw new Error('EPOCH_CHANGED');
    }
    if (epoch && page.epoch !== epoch) {
      reset(lane, page.epoch);
      return { more: true };
    }

    const batched = !directory.witness && typeof directory.mergeBatch === 'function';
    const end = { lane, epoch: page.epoch, after: page.next };
    for (let i = 0; i < page.items.length; i += batched ? perTurn : 1) {
      if (i && i % perTurn === 0) await yieldTurn();
      signal.throwIfAborted();
      if (batched) {
        const last = i + perTurn >= page.items.length;
        await directory.mergeBatch(page.items.slice(i, i + perTurn), lane, last ? end : undefined);
      } else {
        // A protected directory must confirm every observation before it
        // commits that item. No transaction spans the wait for the witness.
        await directory.merge(page.items[i]);
      }
    }
    signal.throwIfAborted();
    if ((!batched || !page.items.length) && (epoch !== page.epoch || after !== page.next)) {
      directory.checkpoint(end);
    }
    stats.batches++;
    stats.items += page.items.length;
    return { epoch: page.epoch, more: page.more };
  }

  let withdrawalDelay = 0;
  let stateDelay = 0;
  let stateRetryAt = 0;

  function backoff(previous) {
    stats.failures++;
    stats.state = 'retry';
    return Math.min(2000, previous ? previous * 2 : 250);
  }

  async function round() {
    let withdrawals;
    try {
      withdrawals = await pull('withdraw');
      withdrawalDelay = 0;
    } catch {
      if (!signal.aborted) withdrawalDelay = backoff(withdrawalDelay);
      return withdrawalDelay;
    }
    if (withdrawals.more) {
      stats.state = 'backlog';
      return backlogMs;
    }

    // An invalid ordinary item must not stall the independent withdrawal lane.
    if (signal.aborted || performance.now() < stateRetryAt) return idleMs;
    try {
      const page = await pull('state', withdrawals.epoch);
      stateDelay = 0;
      stats.state = page.more ? 'backlog' : 'waiting';
      return page.more ? backlogMs : idleMs;
    } catch {
      if (!signal.aborted) {
        stateDelay = backoff(stateDelay);
        stateRetryAt = performance.now() + stateDelay;
      }
      return idleMs;
    }
  }

  async function run() {
    try {
      while (!signal.aborted) {
        const delay = await round();
        if (!signal.aborted) await sleep(delay, undefined, { signal });
      }
    } catch {
      if (!signal.aborted) stats.failures++;
    } finally {
      client.close();
      stats.state = 'stopped';
      active.delete(directory);
    }
  }

  const finished = run();
  return Object.freeze({
    status: () => ({ ...stats }),
    async stop() {
      controller.abort();
      await finished;
    },
  });
}
