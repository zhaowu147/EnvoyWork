// Both readers share one bounded search loop. Each supplies its own read policy.
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import { createHistory, digest, matches, normalize } from './evidence.mjs';

// Internal helpers shared by the two search modes and both read policies.
export { createHistory, plain, list, boundedCalls, maxActionMs, maxFindMs, maxResultBytes, digest, normalize };

const maxPages = 3;
const maxCursors = 128;
const cursorLifetime = 15 * 60_000;
const maxInFlight = 4;
const batchSize = 5;
const maxParallelBatches = 2;
const maxActionMs = 3_000;
const maxFindMs = 8_000;
const maxResultBytes = 768 * 1024;

function requireInput(valid) {
  if (!valid) throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
}

function plain(value, keys, required = keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return keys.includes(key) && field.enumerable && Object.hasOwn(field, 'value');
  });
}

function list(value, max) {
  if (types.isProxy(value) || !Array.isArray(value) || value.length > max
      || Object.getPrototypeOf(value) !== Array.prototype
      || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const property = Object.getOwnPropertyDescriptor(value, i);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return false;
  }
  return true;
}

function validCursor(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && value.isWellFormed() && !/\p{Cc}/u.test(value);
}

function parseQuery(input) {
  requireInput(plain(input, ['terms', 'limit', 'cursor'], ['terms']));
  requireInput(list(input.terms, 8) && input.terms.length > 0);
  const limit = Object.hasOwn(input, 'limit') ? input.limit : 5;
  requireInput(Number.isInteger(limit) && limit > 0 && limit <= 20);
  if (Object.hasOwn(input, 'cursor')) requireInput(validCursor(input.cursor));
  const unique = new Map();
  const words = input.terms.map(term => {
    requireInput(typeof term === 'string' && term.length <= 96 && term.isWellFormed()
      && term.trim() && !term.includes('\0') && Buffer.byteLength(term) <= 96);
    const word = normalize(term.trim());
    if (!unique.has(word)) unique.set(word, term.trim());
    return word;
  });
  const cursor = Object.hasOwn(input, 'cursor') ? input.cursor : null;
  return { terms: [...unique.values()], words, limit, cursor };
}

// Never send a cursor to a different directory or attach it to a new query.
// A retry consumes the same budget even if the transport subsequently fails.
export function continuations() {
  const issued = new Map();
  function consume(binding, cursor) {
    if (cursor === null) return;
    const entry = issued.get(digest([binding, cursor]));
    requireInput(entry && entry.uses < 2 && performance.now() < entry.until);
    entry.uses++;
  }
  function offer(binding, cursor) {
    if (cursor === null) return null;
    const key = digest([binding, cursor]);
    const existing = issued.get(key);
    if (existing) return existing.uses < 2 && performance.now() < existing.until ? cursor : null;
    if (issued.size === maxCursors) issued.delete(issued.keys().next().value);
    issued.set(key, { uses: 0, until: performance.now() + cursorLifetime });
    return cursor;
  }
  return { consume, offer };
}

// Mesh guards and native search transports opt in by function identity.
// Direct calls and host adapters retain their original one-argument API.
const timed = new WeakMap();
export function withDeadline(action) {
  const direct = input => action(input, Infinity);
  timed.set(direct, action);
  return direct;
}

export function callWithDeadline(channel, method, input, deadline) {
  const action = channel[method];
  const registered = timed.get(action);
  return registered ? registered(input, deadline) : Reflect.apply(action, channel, [input]);
}

// Only release the slot when the underlying operation actually settles.
// An unresponsive channel cannot accumulate an unbounded queue after timeout.
function boundedCalls(channel, node, pinned = () => true) {
  let inFlight = 0;
  function sameSource() {
    try {
      return channel.node === node && pinned();
    } catch {
      return false;
    }
  }
  return async function call(method, input, deadline, report) {
    const start = performance.now();
    const search = method === 'search' || method === 'meshSearch';
    const cutoff = Math.min(start + (search ? maxFindMs : maxActionMs), deadline);
    if (!(cutoff > start) || !sameSource()) return null;
    if (inFlight >= maxInFlight) {
      // No remote call took place. Post lookups distinguish local saturation
      // from a refusal by the selected index or an original site.
      report?.('CAPACITY', 'slots');
      return null;
    }
    inFlight++;
    let timer;
    let failure;
    let waiting = true;
    const operation = Promise.resolve().then(() => {
      if (!sameSource() || performance.now() >= cutoff) return null;
      return callWithDeadline(channel, method, input, cutoff);
    })
      .catch(error => {
        // A late refusal must not stop other checks still using this page.
        if (!waiting || performance.now() >= cutoff || !sameSource()) return null;
        // Preserve only protocol codes, never a transport message or payload.
        if (report && error && typeof error === 'object' && !types.isProxy(error)) {
          const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
          if (code === 'UNAVAILABLE') failure = code;
          if (['CAPACITY', 'INVALID_INPUT', 'UNSUPPORTED', 'UNSUPPORTED_VERSION'].includes(code)) report(code);
        }
        return null;
      }).finally(() => { inFlight--; });
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, Math.ceil(cutoff - performance.now()), null);
    });
    try {
      const result = await Promise.race([operation, timeout]);
      if (!sameSource() || performance.now() >= cutoff) return null;
      // A mesh fallback must distinguish an absent endpoint from a reachable
      // one that disagreed. Keep each observation local to this read or batch.
      if (method === 'read' || method === 'readBatch') report?.onRead?.(node, result, failure);
      return result;
    } finally {
      waiting = false;
      clearTimeout(timer);
    }
  };
}

function validPage(page, limit) {
  return plain(page, ['scope', 'records', 'cursor']) && page.scope === 'local'
    && list(page.records, limit) && (page.cursor === null || validCursor(page.cursor));
}

function verifyRead(reply, candidate, history) {
  if (!plain(reply, ['scope', 'status', 'record']) || reply.scope !== 'local') return null;
  if (reply.status === 'conflict' || reply.status === 'expired') {
    if (reply.record === null) candidate.head.blocked = true;
    return null;
  }
  if (reply.status !== 'active' && reply.status !== 'withdrawn') return null;
  const item = history.observe(reply.record, candidate.record.body);
  if (!item || reply.status !== 'active') return null;
  return item;
}

export function createFinder(options) {
  requireInput(plain(options, ['channel']));
  return createLookup(localReader(options.channel));
}

export function localReader(channel) {
  const node = channel?.node;
  const single = () => !('pair' in channel) && !('peer' in channel);
  requireInput(typeof node === 'string' && node.length <= 2048 && URL.canParse(node)
    && new URL(node).origin === node && /^https?:\/\//.test(node)
    && typeof channel.search === 'function' && typeof channel.read === 'function' && single());
  const call = boundedCalls(channel, node, single);
  const history = createHistory();
  const search = (input, deadline, report) => call('search', input, deadline, report);
  async function read(candidate, deadline, report) {
    const { owner, id } = candidate.record.body;
    const reply = await call('read', { owner, id }, deadline, report);
    return { failed: reply === null, item: verifyRead(reply, candidate, history) };
  }
  return { node, scope: 'local', history, search, read };
}

// Plan only the current page, using pair IDs from verified author records.
// Keep the original candidate objects as keys so neither scheduling order
// nor identical owner/id values in two groups can change result positions.
export async function verifyPage(reader, candidates, deadline, {
  people = false, report, atCapacity = () => false,
} = {}) {
  const groups = new Map();
  const checked = new Map();
  const canRead = reader.history.canRead ?? reader.history.current;
  for (const item of candidates) {
    if (item.display !== undefined) {
      if (item.display && reader.history.current(item)) checked.set(item, { item, checkedAt: Date.now() });
      continue;
    }
    if (!canRead(item)) continue;
    const { pair } = item.record.body;
    const batch = people && (reader.batchFor?.(pair) ?? reader.readBatch);
    if (!groups.has(pair)) groups.set(pair, { jobs: [], spent: 0 });
    const { jobs } = groups.get(pair);
    if (!batch || !jobs.length || jobs.at(-1).items.length === batchSize) {
      jobs.push({ batch, items: [] });
    }
    jobs.at(-1).items.push(item);
  }

  async function execute({ batch, items }, cutoff, notify) {
    const live = items.filter(canRead);
    if (!live.length) return;
    const results = batch
      ? await batch(live, cutoff, notify)
      : [await reader.read(live[0], cutoff, notify)];
    live.forEach((item, i) => checked.set(item, people ? results[i] : { ...results[i], checkedAt: Date.now() }));
  }

  const queues = [...groups.values()];
  if (!queues.length) return checked;
  // Single reads remain serial. Only fully negotiated batches can overlap.
  const width = queues.every(q => q.jobs[0].batch) ? maxParallelBatches : 1;
  if (queues.length === 1) {
    const { jobs } = queues[0];
    async function worker() {
      while (jobs.length && !atCapacity()) await execute(jobs.shift(), deadline, report);
    }
    await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, worker));
    return checked;
  }

  // No group can hold both workers. Reserve time for the remaining groups
  // and prefer those that have used less time on this page. A refusal stops
  // only the affected queue. No extra reads, retry, or extension of the page.
  let untried = queues.length;
  async function groupedWorker() {
    while (queues.length) {
      const start = performance.now();
      if (start >= deadline) return;
      // A group that has used its first turn must not reserve another share
      // while some groups have yet to start. Equal times retain queue order.
      const rounds = Math.ceil((untried || queues.length) / width);
      if (untried) untried--;
      const cutoff = start + (deadline - start) / rounds;
      const queue = queues.sort((a, b) => a.spent - b.spent).shift();
      let full = false;
      await execute(queue.jobs.shift(), cutoff, (reason, source) => {
        if (reason === 'CAPACITY') full = true;
        report?.(reason, source);
      });
      queue.spent += performance.now() - start;
      if (!full && queue.jobs.length) queues.push(queue);
    }
  }
  await Promise.all(Array.from({ length: width }, groupedWorker));
  return checked;
}

export function createLookup(reader, cursors = continuations()) {
  const { node, scope, history, search } = reader;

  async function find(input) {
    const deadline = performance.now() + maxFindMs;
    const { terms, words, limit, cursor: start } = parseQuery(input);
    const binding = digest([...new Set(words)].sort());
    cursors.consume(binding, start);
    const visited = new Set([start]);
    const attempted = new Set();
    const declined = new Set();
    const checked = [];
    let cursor = start;
    let incomplete = false;
    let searchFailed = false;
    let readFailures = 0;
    let blocked = false;
    let limited = false;
    function report(code, source) {
      if (code !== 'CAPACITY') return;
      blocked = true;
      if (source !== 'slots') limited = true;
    }

    for (let page = 0; page < maxPages; page++) {
      const remaining = limit - attempted.size;
      const request = { terms: [...terms], limit: remaining };
      if (cursor !== null) request.cursor = cursor;
      // Only the first search of this invocation may use the full balance.
      // A user-supplied continuation starts at page zero too.
      const cutoff = page === 0 ? deadline : Math.min(deadline, performance.now() + maxActionMs);
      const result = await search(request, cutoff, report);
      if (!validPage(result, remaining)) {
        searchFailed = true;
        // Only a previously issued cursor is safe for an explicit later attempt.
        if (!limited) cursor = null;
        break;
      }
      cursor = result.cursor;
      if (cursor !== null && visited.has(cursor)) {
        incomplete = true;
        cursor = null;
      }
      visited.add(cursor);

      // Verify the whole bounded page before reading any hit. A second
      // signature can supersede or suspend a hit earlier in this same page.
      const candidates = new Map();
      for (const record of result.records) {
        const item = history.observe(record);
        if (item?.display === false) declined.add(item.key);
        if (!item || !matches(item.record.body, words)) incomplete = true;
        else candidates.set(item.key, item);
      }
      const pending = [];
      for (const candidate of candidates.values()) {
        if (declined.has(candidate.key)) {
          attempted.add(candidate.key);
          incomplete = true;
          continue;
        }
        if (attempted.has(candidate.key)) continue;
        if (!(history.canRead ?? history.current)(candidate)) {
          incomplete = true;
          continue;
        }
        attempted.add(candidate.key);
        pending.push(candidate);
      }
      const results = await verifyPage(reader, pending, deadline, {
        report, atCapacity: () => blocked,
      });
      for (const candidate of pending) {
        const { failed, item, checkedAt } = results.get(candidate) ?? {};
        if (failed) readFailures++;
        const evidence = item && matches(item.record.body, words);
        if (evidence && item.witnessed) evidence.witnessed = true;
        if (evidence && item.display) evidence.display = item.display;
        if (evidence) checked.push({ item, evidence: { ...evidence, checkedAt } });
        else incomplete = true;
      }
      if (blocked || cursor === null || attempted.size >= limit || performance.now() >= deadline) break;
    }

    // An overlapping search, a later page or the clock can invalidate a
    // previously verified entry while this call is still awaiting I/O.
    const current = checked.filter(({ item }) => !declined.has(item.key) && history.current(item));
    const records = current.map(({ item }) => item.record);
    const evidence = current.map(entry => entry.evidence);
    const owners = new Set(records.map(record => record.body.owner)).size;
    const unavailable = !records.length && (searchFailed || (readFailures > 0 && readFailures === attempted.size));
    let status = records.length ? 'found' : 'empty';
    if (incomplete || searchFailed || cursor !== null || current.length < checked.length) status = 'partial';
    if (unavailable) status = 'unavailable';
    if (limited) status = records.length ? 'partial' : 'capacity';
    const response = { status, node, scope, records, evidence, owners, cursor: cursors.offer(binding, cursor) };
    if (limited) response.code = 'CAPACITY';
    if (Buffer.byteLength(JSON.stringify(response)) > maxResultBytes) {
      return { ...response, status: limited ? 'capacity' : 'partial', records: [], evidence: [], owners: 0, cursor: null };
    }
    return response;
  }

  return { find };
}
