// One bounded aggregate per gateway. Never retain a request, URL, tool
// argument or error message. Only an allowed operation and outcome can cross.
import { performance } from 'node:perf_hooks';

const operations = new Set([
  'home', 'manifest', 'skill', 'describe', 'mcp', 'search', 'meshSearch',
  'read', 'readBatch', 'head', 'submit', 'mail', 'changes', 'meshChanges', 'other',
  'portableInfo', 'portableRead', 'portableSearch', 'portableSubmit', 'portableChanges',
]);
const capacityReasons = new Set([
  'entry', 'inFlight', 'search', 'read', 'meshSearch', 'publish', 'withdraw',
  'mailRate', 'mailInFlight', 'changes', 'meshChanges', 'response', 'backend',
  'portableSearch', 'portableChanges',
]);
const pending = new WeakMap();

export function markOperation(res, name) {
  const current = pending.get(res);
  if (current && operations.has(name)) current.operation = name;
}

export function markRead(res, count, merged = 0) {
  const current = pending.get(res);
  if (current) {
    current.readKeys = count;
    current.mergedKeys = merged;
  }
}

export function markCapacity(res, reason) {
  const current = pending.get(res);
  if (current && capacityReasons.has(reason)) current.reason = reason;
}

// JSON-RPC errors and failed tools can both use an HTTP 200 envelope.
export function markRpcError(res, code) {
  const current = pending.get(res);
  if (current) current.status = code === 'UNAVAILABLE' ? 503 : code === 'CAPACITY' ? 429 : 400;
}

function empty() {
  return { requests: 0, ok: 0, rejected: 0, capacity: 0, unavailable: 0, durationUs: 0, maxUs: 0 };
}

function add(row, status, elapsed) {
  row.requests++;
  row.durationUs += elapsed;
  row.maxUs = Math.max(row.maxUs, elapsed);
  if (status >= 500) row.unavailable++;
  else if (status >= 400) {
    row.rejected++;
    if (status === 429) row.capacity++;
  } else row.ok++;
}

export function createMetrics(server, output = process.stderr) {
  let totals = empty();
  let rows = Object.create(null);
  let capacityByReason = Object.create(null);
  let readKeys = 0;
  let mergedKeys = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let active = 0;
  let closing = false;
  let timer;
  let writing = false;

  function flush() {
    // Do not queue samples behind a stalled consumer. Coalesce into the same
    // counters until a later tick. Shutdown never waits for an output pipe.
    if (!totals.requests || writing || output.destroyed || output.writableNeedDrain) return;
    const line = JSON.stringify({
      event: 'gateway_metrics', ...totals, readKeys, mergedKeys, peakInFlight, capacityByReason, operations: rows,
    }) + '\n';
    totals = empty();
    rows = Object.create(null);
    capacityByReason = Object.create(null);
    readKeys = 0;
    mergedKeys = 0;
    peakInFlight = inFlight;
    // Writable notifies the callback first and then emits 'error' on a broken
    // pipe. Keep at most one in-flight line and release its listener on success.
    const failed = () => { writing = false; };
    try {
      writing = true;
      output.once('error', failed);
      output.write(line, error => {
        if (error) return;
        output.off('error', failed);
        writing = false;
        if (closing && !active) flush();
      });
    } catch {
      output.off('error', failed);
      writing = false;
    }
  }

  server.on('listening', () => {
    closing = false;
    timer = setInterval(flush, 60_000).unref();
  });
  server.on('close', () => {
    clearInterval(timer);
    closing = true;
    if (!active) flush();
  });

  function observe(res) {
    active++;
    const start = performance.now();
    const current = { operation: 'other', status: 0 };
    pending.set(res, current);
    function finish() {
      res.off('finish', finish);
      res.off('close', finish);
      pending.delete(res);
      const status = res.writableFinished ? current.status || res.statusCode : 503;
      const elapsed = Math.max(0, Math.round((performance.now() - start) * 1000));
      const row = rows[current.operation] ??= empty();
      add(row, status, elapsed);
      add(totals, status, elapsed);
      readKeys += current.readKeys ?? 0;
      mergedKeys += current.mergedKeys ?? 0;
      if (status === 429) {
        const reason = current.reason ?? 'other';
        capacityByReason[reason] = (capacityByReason[reason] ?? 0) + 1;
      }
      active--;
      if (closing && !active) flush();
    }
    res.once('finish', finish);
    res.once('close', finish);
  }

  // Use the gateway's actual occupied slots, excluding pre-admission refusals.
  observe.inFlight = count => {
    inFlight = count;
    peakInFlight = Math.max(peakInFlight, count);
  };
  return observe;
}
