// Only signed public state leaves this HTTP endpoint. There is no peer selector,
// search request, checkpoint mutation or MCP tool on this path.
import { verifyMeshItem } from '../core/mesh.mjs';
import { bucket, fields } from './actions.mjs';
import { fail } from './wire.mjs';

const maxWaiters = 8;
const probeMs = 150;
const validEpoch = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
const sequence = value => Number.isSafeInteger(value) && value >= 0;

function validBatch(batch, { lane, after, limit }, pair) {
  if (!fields(batch, ['epoch', 'lane', 'next', 'more', 'items'])) return false;
  const { epoch, next, more, items } = batch;
  if (!validEpoch(epoch) || batch.lane !== lane || !sequence(next) || typeof more !== 'boolean'
      || !Array.isArray(items) || items.length > limit) return false;
  if (!items.length) return !more && next === after;
  if (next <= after) return false;
  const now = Date.now();
  for (const item of items) {
    const { record, expired, conflict } = verifyMeshItem(item, lane, now);
    const identity = record?.body ?? expired ?? conflict[0];
    if (pair && identity.pair !== pair) return false;
  }
  return true;
}

export function createChanges(directory, pair) {
  if (typeof directory.changes !== 'function') throw new TypeError('INVALID_DIRECTORY');
  const withdraw = bucket(32);
  const state = bucket(32);
  const mesh = pair === undefined;
  const waitMs = mesh ? 6000 : 3000;
  const waiters = new Set();
  let interval;

  function batch(input) {
    let result;
    try {
      result = directory.changes(input);
    } catch (error) {
      if (error?.code === 'CAPACITY') fail('CAPACITY', 'backend');
      fail(error?.code === 'INVALID_INPUT' ? error.code : 'UNAVAILABLE');
    }
    try {
      if (validBatch(result, input, pair)) return result;
    } catch {
      // Bad evidence is a local service failure, not a rejection of the caller's cursor.
    }
    fail('UNAVAILABLE');
  }

  // Index writes arrive via independent merges, without a submit event.
  // Probe just the earliest pending position in each lane, once per tick.
  function probe() {
    let after = Number.MAX_SAFE_INTEGER;
    let stateAfter = Number.MAX_SAFE_INTEGER;
    for (const waiter of waiters) {
      after = Math.min(after, waiter.after);
      stateAfter = Math.min(stateAfter, waiter.state);
    }
    try {
      const w = batch({ lane: 'withdraw', after, limit: 1 });
      const s = batch({ lane: 'state', after: stateAfter, limit: 1 });
      for (const waiter of waiters) {
        if (w.epoch !== waiter.epoch || s.epoch !== waiter.epoch
            || w.next > waiter.after || s.next > waiter.state) waiter.finish(true);
      }
    } catch (error) {
      for (const waiter of waiters) waiter.finish(false, error);
    }
  }

  function waitForChange(res, after, { epoch, state }) {
    return new Promise((resolve, reject) => {
      const waiter = { after, epoch, state, finish };
      function finish(changed = false, error) {
        clearTimeout(timer);
        res.off('close', finish);
        waiters.delete(waiter);
        if (interval && !waiters.size) {
          clearInterval(interval);
          interval = undefined;
        }
        if (error) reject(error);
        else resolve(changed);
      }
      // Cover a withdrawal between the final index probe and timeout.
      // A paired directory already wakes synchronously on submission.
      const timer = setTimeout(() => finish(mesh), waitMs);
      res.once('close', finish);
      waiters.add(waiter);
      if (mesh && !interval) interval = setInterval(probe, probeMs);
    });
  }

  async function poll(input, res, listening) {
    if (!fields(input, ['lane', 'after', 'limit', 'wait'])) fail('INVALID_INPUT');
    const { lane, after, limit, wait } = input;
    if ((lane !== 'withdraw' && lane !== 'state') || !sequence(after)
        || !Number.isInteger(limit) || limit < 1 || limit > 32) fail('INVALID_INPUT');
    if (wait !== undefined && (lane !== 'withdraw' || !fields(wait, ['epoch', 'state'])
        || !validEpoch(wait.epoch) || !sequence(wait.state))) fail('INVALID_INPUT');

    const charge = lane === 'withdraw' ? withdraw : state;
    charge(1, mesh ? 'meshChanges' : 'changes');
    const cursor = { lane, after, limit };
    const first = batch(cursor);
    if (!wait || first.items.length || wait.epoch !== first.epoch
        || !listening || res.destroyed || waiters.size >= maxWaiters) return first;
    const ordinary = batch({ lane: 'state', after: wait.state, limit: 1 });
    if (ordinary.epoch !== first.epoch || ordinary.items.length) return first;

    // Both reads and listener registration are synchronous. No submission can
    // interleave between the last empty read and registration on this instance.
    const changed = await waitForChange(res, after, wait);
    return changed && !res.destroyed ? batch(cursor) : first;
  }

  function wake() {
    for (const waiter of waiters) waiter.finish(true);
  }
  function cancel() {
    for (const waiter of waiters) waiter.finish();
  }
  return { poll, wake, cancel };
}
