// Each receiver pulls one kind of public evidence into one index. It never
// serves as a directory, a search client or a message relay.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises';
import { isOwner, pairId } from '../core/index.mjs';
import { verifyMeshItem } from '../core/mesh.mjs';
import { verifyPortableItem } from '../core/portable.mjs';
import { origin as validOrigin } from '../core/wire.mjs';
import { neighbor } from './wire.mjs';

const active = new WeakSet();
const limit = 32;
const perTurn = 4;
const epochPattern = /^[A-Za-z0-9_-]{16,128}$/;

function check(value, code = 'INVALID_BATCH') {
  if (!value) throw Object.assign(new Error(code), { code });
}

// A neighbor's durable generation also pins its node key. Never confuse
// the short-lived people epoch in a card with the changes database epoch.
function generation(client, raw, prefix) {
  if (!client) return raw;
  const digest = createHash('sha256').update(raw).digest('base64url');
  return prefix + client.key.slice(4) + '_' + digest;
}

function position(index, node, lane, prefix) {
  const { epoch, after } = index.progress(node, lane);
  check(Number.isSafeInteger(after) && after >= 0);
  if (epoch === null) {
    check(after === 0);
    return { epoch, after };
  }
  check(typeof epoch === 'string' && epochPattern.test(epoch));
  if (!prefix) return { epoch, after };
  const end = prefix.length + 43;
  const key = 'ew1:' + epoch.slice(prefix.length, end);
  check(epoch.length === end + 44 && epoch.startsWith(prefix) && epoch[end] === '_' && isOwner(key));
  return { epoch, after, key };
}

function validate(page, lane, after) {
  check(page && typeof page === 'object' && !Array.isArray(page) && Object.keys(page).length === 5
    && page.lane === lane && typeof page.epoch === 'string' && epochPattern.test(page.epoch)
    && Number.isSafeInteger(page.next) && typeof page.more === 'boolean'
    && Array.isArray(page.items) && page.items.length <= limit);
  check(page.items.length ? page.next > after : page.next === after && !page.more);
}

function source({ index, node, directory, pair, signal, stats, portable }) {
  const client = directory ? null : neighbor(node, signal, stats, portable);
  const prefix = directory ? null : portable ? 'p11_' : 'm6_';
  const verifyItem = portable ? verifyPortableItem : verifyMeshItem;
  const worker = { state: 'starting', run };
  let caughtUp;
  let directUntil = 0;
  let retryStateAt = 0;
  let stateDelay = 0;
  let sourceDelay = 0;
  let idleDelay = 0;

  function read(lane) {
    return position(index, node, lane, prefix);
  }

  function checkpoint(lane, epoch, after) {
    signal.throwIfAborted();
    index.checkpoint(node, { lane, epoch, after });
  }

  function hint(cursor) {
    if (!client || !caughtUp || performance.now() < directUntil || caughtUp.id !== cursor.epoch) return;
    try {
      const state = read('state');
      if (state.epoch === cursor.epoch) return { epoch: caughtUp.raw, state: state.after };
    } catch {
      // The ordinary pull will report the failure. Withdrawals remain usable.
    }
  }

  async function pull(lane, withdrawal) {
    const cursor = read(lane);
    const wait = lane === 'withdraw' ? hint(cursor) : undefined;
    if (withdrawal && cursor.epoch && cursor.epoch !== withdrawal.id) {
      check(!client || cursor.key === client.key);
      checkpoint(lane, withdrawal.id, 0);
      stats.resets++;
      cursor.epoch = withdrawal.id;
      cursor.after = 0;
    }
    const input = { lane, after: cursor.after, limit };
    if (wait) input.wait = wait;
    let page;
    try {
      page = client ? await client.page(input, cursor.key) : directory.changes(input);
    } catch (error) {
      if (wait && error.code === 'WAIT_REFUSED') directUntil = performance.now() + 60_000;
      throw error;
    }
    signal.throwIfAborted();
    validate(page, lane, cursor.after);
    const id = generation(client, page.epoch, prefix);
    // If the source changes between lanes, first revisit its withdrawals.
    if (withdrawal) check(id === withdrawal.id);
    if (cursor.epoch && cursor.epoch !== id) {
      checkpoint(lane, id, 0);
      stats.resets++;
      return { more: true };
    }

    let turn = typeof index.mergeBatch === 'function' ? [] : null;
    for (let i = 0; i < page.items.length; i++) {
      if (i && i % perTurn === 0) await yieldTurn();
      signal.throwIfAborted();
      let item;
      try {
        item = verifyItem(page.items[i], lane);
        if (directory) {
          const header = item.record?.body ?? item.expired ?? item.conflict[0];
          check(header.pair === pair);
        }
      } catch (error) {
        // Preserve the verified prefix, including any signed withdrawals.
        // Never checkpoint a page that failed the receiver's own checks.
        if (turn?.length) index.mergeBatch(node, turn, lane);
        throw error;
      }
      if (!turn) {
        index.merge(item);
        continue;
      }
      turn.push(item);
      const last = i + 1 === page.items.length;
      if (last || turn.length === perTurn) {
        const end = last ? { lane, epoch: id, after: page.next } : undefined;
        index.mergeBatch(node, turn, lane, end);
        turn = [];
      }
    }
    if ((!turn || !page.items.length) && (cursor.epoch !== id || cursor.after !== page.next)) {
      checkpoint(lane, id, page.next);
    }
    stats.batches++;
    stats.items += page.items.length;
    return { id, raw: page.epoch, more: page.more, count: page.items.length, waited: !!wait };
  }

  function retry(previous) {
    stats.failures++;
    worker.state = 'retry';
    caughtUp = undefined;
    client?.invalidate();
    return Math.min(15_000, previous ? previous * 2 : 250);
  }

  async function round() {
    const started = performance.now();
    let withdrawn;
    try {
      withdrawn = await pull('withdraw');
      sourceDelay = 0;
    } catch {
      if (!signal.aborted) sourceDelay = retry(sourceDelay);
      return sourceDelay;
    }
    caughtUp = undefined;
    if (withdrawn.more) {
      worker.state = 'backlog';
      return 50;
    }
    if (signal.aborted || performance.now() < retryStateAt) return 250;
    let normal;
    try {
      normal = await pull('state', withdrawn);
      stateDelay = 0;
    } catch {
      if (!signal.aborted) {
        stateDelay = retry(stateDelay);
        retryStateAt = performance.now() + stateDelay;
      }
      return 250;
    }
    if (normal.more) {
      worker.state = 'backlog';
      return 50;
    }

    worker.state = 'waiting';
    caughtUp = withdrawn;
    if (!client) return withdrawn.count || normal.count ? 50 : 150;
    if (withdrawn.count || normal.count || (withdrawn.waited && performance.now() - started >= 500)) {
      idleDelay = 0;
      return 50;
    }
    // Immediate empty answers (including a full waiting pool) must not spin.
    idleDelay = Math.min(1000, idleDelay ? idleDelay * 2 : 100);
    return idleDelay;
  }

  async function run() {
    try {
      while (!signal.aborted) {
        const before = client?.bytes ?? 0;
        const delay = await round();
        // Pace large batches per source without a shared queue or waiting for
        // another neighbor. At most one response per worker is being read.
        const byteDelay = client ? Math.ceil((client.bytes - before) / 2048) : 0;
        if (!signal.aborted) await sleep(Math.max(delay, byteDelay), undefined, { signal });
      }
    } finally {
      client?.close();
      worker.state = 'stopped';
    }
  }
  return worker;
}

export function startMesh(options = {}) {
  return start(options, false);
}

export function startPortable({ index, origin, neighbors } = {}) {
  return start({ index, origin, neighbors }, true);
}

function start({ index, directory, origin, peer, neighbors = [] }, portable) {
  check(validOrigin(origin) && Array.isArray(neighbors) && neighbors.length <= 8
    && new Set(neighbors).size === neighbors.length, 'INVALID_INPUT');
  for (const node of neighbors) check(validOrigin(node) && node !== origin, 'INVALID_INPUT');
  const pair = peer == null ? null : pairId(origin, peer);
  check(!pair || typeof directory?.changes === 'function', 'INVALID_INPUT');
  check(index && ['progress', 'checkpoint', 'merge'].every(name => typeof index[name] === 'function'),
    'INVALID_INPUT');
  check(!active.has(index), 'BUSY');

  const controller = new AbortController();
  const stats = { requests: 0, cards: 0, bytes: 0, batches: 0, items: 0, failures: 0, resets: 0 };
  const shared = { index, stats, signal: controller.signal, portable };
  const workers = [];
  if (pair) workers.push(source({ ...shared, node: origin, pair, directory }));
  for (const node of neighbors) workers.push(source({ ...shared, node }));

  active.add(index);
  const finished = Promise.allSettled(workers.map(worker => worker.run()));
  let stopped = false;
  return Object.freeze({
    stats() {
      const states = workers.map(w => w.state);
      const state = stopped ? 'stopped' : states.includes('retry') ? 'retry'
        : states.includes('backlog') ? 'backlog' : states.includes('starting') ? 'starting' : 'waiting';
      return { ...stats, state, sources: workers.length,
        retrying: states.filter(s => s === 'retry').length };
    },
    async stop() {
      controller.abort();
      await finished;
      if (!stopped) {
        stopped = true;
        active.delete(index);
      }
    },
  });
}
