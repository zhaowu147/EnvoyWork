import { parseWitnessRequest } from '../core/witness.mjs';
import { readGuarded } from '../transport/witness.mjs';

const delays = [50, 200, 500, 1000, 2000, 3200];
const maxWaiting = 1024;
const maxAuto = 8;
const maxManual = 16;
export const feedPath = '/v8/feed';
export const displayPath = '/v9/feed';

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function identify({ owner, id }) {
  return owner + '/' + id;
}

export function createWitness(store, feed) {
  if (feed && typeof store.feed !== 'function') fail('UNAVAILABLE');
  const pin = Object.freeze({ node: store.node, stamp: store.stamp });
  const jobs = new Map();
  const inFlight = new Set();
  let manual = 0;
  let automatic = 0;
  let timer;
  let closed = false;

  async function confirm(key, revision) {
    // Never take either address from the request or from a received head.
    // Preserve signed vetoes even when the other request failed.
    const replies = await Promise.allSettled([
      readGuarded(store.a, pin, key),
      readGuarded(store.b, pin, key),
    ]);
    const evidence = replies.map(reply => reply.status === 'fulfilled' ? reply.value : undefined);
    const head = store.reconcile(key, revision, evidence);
    if (evidence.includes(undefined)) fail('UNAVAILABLE');
    return head;
  }

  function refresh(key, revision) {
    const task = confirm(key, revision);
    inFlight.add(task);
    return task.finally(() => inFlight.delete(task));
  }

  function remove(id) {
    jobs.delete(id);
    if (!jobs.size) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function attempt(id, job) {
    automatic++;
    job.due = Infinity;
    try {
      const snapshot = store.snapshot(job.key);
      if (snapshot.kind !== 'pending' || await refresh(job.key, snapshot.revision)) {
        if (jobs.get(id) === job) remove(id);
        return;
      }
    } catch {
      // No confirmation on an error. Retry only this job's remaining budget.
    } finally {
      automatic--;
    }
    if (closed || jobs.get(id) !== job) return;
    if (++job.attempt === delays.length) return remove(id);
    job.due = performance.now() + delays[job.attempt];
    jobs.delete(id);
    jobs.set(id, job);
  }

  // One start per tick, at most eight outstanding pairs of requests. A
  // duplicate observation cannot multiply jobs or reset an active retry.
  function tick() {
    if (closed || automatic >= maxAuto) return;
    const now = performance.now();
    for (const [id, job] of jobs) {
      if (job.due <= now) {
        void attempt(id, job);
        break;
      }
    }
  }

  function schedule(key, revision) {
    const id = identify(key);
    const previous = jobs.get(id);
    if (previous?.revision === revision) return;
    if (!previous && jobs.size >= maxWaiting) fail('CAPACITY');
    jobs.set(id, { key, revision, attempt: 0, due: performance.now() + delays[0] });
    timer ??= setInterval(tick, 25).unref();
  }

  async function handle(path, input) {
    if (closed) fail('UNAVAILABLE');
    if (path === feedPath || path === displayPath) {
      const display = path === displayPath;
      if (!feed || (display && !store.displayFeed)) fail('INVALID_INPUT');
      return feed.respond(store, input, display);
    }
    let request;
    try {
      request = parseWitnessRequest(path, input);
    } catch {
      fail('INVALID_INPUT');
    }
    const { nonce, stamp, head } = request;
    const key = { pair: store.pair, owner: (head ?? request).owner, id: (head ?? request).id };
    if (stamp !== pin.stamp || (head ?? request).pair !== key.pair) fail('INVALID_INPUT');
    if (path === '/v7/observe') {
      const state = store.observe(head);
      if (state.kind === 'pending') schedule(key, state.revision);
      else remove(identify(key));
      return { nonce, stamp, ok: true };
    }
    if (path === '/v7/check') return { nonce, stamp, head: store.check(key) };
    if (path !== '/v7/refresh') fail('INVALID_INPUT');
    if (manual >= maxManual) fail('CAPACITY');
    manual++;
    try {
      const { revision } = store.snapshot(key);
      const confirmed = await refresh(key, revision);
      return { nonce, stamp, head: confirmed };
    } finally {
      manual--;
    }
  }

  async function close() {
    closed = true;
    clearInterval(timer);
    jobs.clear();
    await Promise.allSettled(inFlight);
  }

  // Recover a bounded set after interruption. All remaining floors are
  // still durable and can be refreshed by key when both originals are up.
  for (const key of store.pending(maxWaiting)) schedule(key, 0);
  return Object.freeze({ handle, close });
}
