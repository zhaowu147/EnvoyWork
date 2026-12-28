// Each isolated reader has its own assistant instance. It receives only the
// expected public originals and the host's trust decision, never a time limit.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';

const elapsed = start => Math.round((performance.now() - start) * 100) / 100;
const statuses = ['found', 'empty', 'partial', 'unavailable', 'capacity', 'unsupported'];

async function reader({ index, pin, records, protocol, method }) {
  const load = name => import(pathToFileURL(join(process.cwd(), name)).href);
  const { joinNetwork } = await load('assistant/index.mjs');
  const { verifyProof } = await load('core/display.mjs');
  const mcp = protocol === 'mcp';
  const people = method === 'find';
  const snapshots = [];
  const observations = [];
  let current;
  let unexpected = 0;
  // Close over the specific request. A G9 response can complete while a
  // later call is under way, after the earlier user-facing result settled.
  subscribe('http.client.request.start', ({ request }) => {
    if (!current || 'http://' + request.getHeader('host') !== index) {
      unexpected++;
      return;
    }
    const row = current;
    row.requests++;
    if (!row.page) return;
    if (request.method !== 'POST' || request.path !== (mcp ? '/mcp' : '/v6/search')) unexpected++;
    request.once('response', response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size <= 512 * 1024) chunks.push(chunk);
      });
      response.once('end', () => {
        if (response.complete && size <= 512 * 1024) {
          row.receivedMs = elapsed(row.start);
          row.bytes = Buffer.concat(chunks);
        }
      });
    });
  });

  current = { requests: 0, start: performance.now() };
  const network = await joinNetwork(index + (mcp ? '/mcp' : ''), {
    allowNode: node => node === index, displays: [pin],
  });
  const discovery = { joinMs: elapsed(current.start), metadata: current.requests };
  current = null;
  assert.ok(network.node === index && discovery.metadata === (mcp ? 4 : 1) && !unexpected);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  process.send(discovery);

  function verify(result, row, now) {
    assert.ok(result.node === index && result.scope === 'mesh' && result.coverage === 'local');
    assert.equal(result.cursor, null);
    if (result.status === 'unavailable') {
      assert.deepEqual(result.records, []);
      assert.deepEqual(result.evidence, []);
      return 0;
    }
    assert.equal(result.status, 'found');
    const body = JSON.parse(row.bytes);
    const page = mcp ? body.result.structuredContent : body;
    assert.deepEqual(result.records, page.records);
    assert.equal(result.records.length, records.length);
    assert.equal(result.evidence.length, records.length);
    if (people) assert.ok(page.requestId === result.requestId && result.incomplete === false);
    const seen = new Set();
    for (const [i, record] of result.records.entries()) {
      const original = records.find(expected => record.signature === expected.signature);
      assert.ok(original && same(record, original) && !seen.has(record.signature));
      seen.add(record.signature);
      const { at, until, tip } = verifyProof(pin, record, page.proofs[i], now);
      assert.deepEqual(result.evidence[i].display, { at, until, tip });
      assert.equal(result.evidence[i].witnessed, undefined);
    }
    return seen.size;
  }

  for (;;) {
    const [message] = await once(process, 'message');
    if (message === 'finish') {
      loop.disable();
      return {
        stable: snapshots.every(({ result, copy }) => same(result, copy)),
        unexpected, requests: observations.map(row => row.requests),
        arrivedMs: observations.map(row => row.receivedMs ?? null),
      };
    }
    assert.equal(message, 'page');
    const input = people ? { must: [['collection']], limit: 5 } : { terms: ['collection'], limit: 5 };
    loop.reset();
    const row = current = { requests: 0, page: true, start: performance.now() };
    observations.push(row);
    let result;
    try { result = await network[method](input); } catch { /* Retain the failed sample. */ }
    const ms = elapsed(row.start);
    const now = Date.now();
    current = null;
    const status = statuses.includes(result?.status) ? result.status : 'error';
    const sample = {
      status, ms, requests: row.requests, hits: result?.records?.length ?? 0, verified: 0, valid: false,
      loopMaxMs: loop.count ? Math.round(loop.max / 1e4) / 100 : null,
      afterBodyMs: row.receivedMs === undefined ? null : Math.max(0, Number((ms - row.receivedMs).toFixed(2))),
    };
    const start = performance.now();
    try {
      snapshots.push({ result, copy: structuredClone(result) });
      sample.verified = verify(result, row, now);
      sample.valid = true;
    } catch { /* A bad result is not a reason to repeat this page. */ }
    sample.recheckMs = elapsed(start);
    process.send(sample);
  }
}

if (import.meta.main) {
  try {
    const [config] = await once(process, 'message');
    process.send(await reader(config));
  } catch {
    process.exitCode = 1;
  } finally {
    process.disconnect();
  }
}

export async function openReader(stack, assistant, config, signal) {
  const child = fork(import.meta.filename, [], {
    cwd: assistant, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + import.meta.filename],
  });
  const closed = new Promise(resolve => child.once('close', (...args) => resolve(args)));
  stack.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  async function exchange(value) {
    signal.throwIfAborted();
    const reply = once(child, 'message', { signal });
    child.send(value);
    const result = await Promise.race([reply, closed]);
    assert.ok(result[0] && typeof result[0] === 'object' && result[1] === undefined);
    return result[0];
  }
  const discovery = await exchange(config);
  return {
    discovery,
    page: () => exchange('page'),
    async finish() {
      const summary = await exchange('finish');
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      const status = await Promise.race([closed, once(deadline, 'abort')]);
      assert.deepEqual(status, [0, null]);
      return summary;
    },
  };
}
