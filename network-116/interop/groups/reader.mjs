// Fresh assistant, no service package or publisher state. Count actual requests
// (including discovery and failed reads) rather than inferring them from results.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let phase = 'start';
const elapsed = start => Math.round((performance.now() - start) * 100) / 100;

function observe(index, origins, allowed, protocol) {
  const path = protocol === 'http' ? '/v6/search' : '/mcp';
  const blank = () => ({ searches: 0, reads: origins.map(() => 0), witness: 0, other: 0, bytes: 0 });
  let sample = blank();
  let unapproved = 0;
  const origin = request => 'http://' + request.getHeader('host');
  subscribe('http.client.request.start', ({ request }) => {
    const node = origin(request);
    const site = origins.indexOf(node);
    if (!allowed.has(node)) unapproved++;
    if (node === index && request.path === path) sample.searches++;
    else if (site >= 0 && request.path === '/v1/read') sample.reads[site]++;
    else if (request.path === '/v7/check') sample.witness++;
    else sample.other++;
  });
  subscribe('http.client.response.finish', ({ request, response }) => {
    if (origin(request) === index && request.path === path) {
      sample.bytes += Number(response.headers['content-length'] ?? 0);
    }
  });
  return () => {
    assert.equal(unapproved, 0);
    const result = sample;
    sample = blank();
    return result;
  };
}

async function inspect(input) {
  const { index, origins, displays, protocol, method, access, expected, owner, fallback, partial, paginate } = input;
  const url = pathToFileURL(join(process.cwd(), 'assistant/index.mjs'));
  const { joinNetwork } = await import(url.href);
  const allowed = new Set([index, ...access]);
  const sample = observe(index, origins, allowed, protocol);
  phase = 'join';
  const started = performance.now();
  const network = await joinNetwork(index + (protocol === 'mcp' ? '/mcp' : ''), {
    allowNode: site => allowed.has(site), displays, alternatives: access,
  });
  assert.equal(network.node, index);
  const joinMs = elapsed(started);
  const discovery = sample();
  const metadata = discovery.searches + discovery.other;
  assert.equal(metadata, (protocol === 'http' ? 1 : 4) + access.length);
  assert.deepEqual(discovery.reads, [0, 0, 0, 0]);
  assert.equal(discovery.witness, 0);
  if (input.disconnect) {
    const resume = once(process, 'message');
    process.send({ ready: true });
    const [go, handle] = await resume;
    assert.ok(go === true && handle === undefined);
  }

  const word = owner ? 'coincident' : input.retained ? 'retained' : 'collection';
  const query = method === 'lookup' ? { terms: [word] } : { must: [[word]], ...(owner ? { owner } : {}) };
  const pages = [];
  const bySignature = new Map(expected.map(item => [item.signature, item]));
  const signatures = records => records.map(row => row.signature).sort();
  async function page(options, count, incomplete) {
    const begin = performance.now();
    const result = await network[method]({ ...query, ...options });
    const ms = elapsed(begin);
    const calls = sample();
    phase = 'calls';
    assert.equal(calls.other + calls.witness, 0);
    assert.ok(calls.searches === 1 && calls.bytes > 0);
    assert.deepEqual(calls.reads, fallback ? [1, 1, 0, 0] : [0, 0, 0, 0]);
    phase = 'result';
    assert.ok(result.node === index && result.scope === 'mesh' && result.coverage === 'local');
    assert.equal(result.status, incomplete ? 'partial' : 'found');
    assert.equal(result.records.length, count);
    assert.equal(result.evidence.length, count);
    let proved = 0;
    for (const [i, record] of result.records.entries()) {
      const target = bySignature.get(record.signature);
      assert.ok(target && record.body.pair === target.pair);
      const evidence = result.evidence[i];
      assert.ok(!evidence.witnessed);
      if (target.live) assert.equal(evidence.display, undefined);
      else {
        const { at, until, tip } = evidence.display;
        assert.ok(Number.isSafeInteger(tip) && tip > 0 && at <= Date.now() + 2000);
        assert.ok(until === at + 30_000 && until > Date.now());
        proved++;
      }
    }
    pages.push({ ms, status: result.status, records: count, proved, ...calls });
    return result;
  }

  phase = 'first';
  const first = await page({ limit: 5 }, expected.length, partial);
  assert.equal(first.cursor, null);
  assert.deepEqual(signatures(first.records), signatures(expected));
  if (paginate) {
    phase = 'first_part';
    const one = await page({ limit: 3 }, 3, true);
    assert.ok(one.cursor);
    const next = { limit: 3, cursor: one.cursor };
    if (method === 'find') next.requestId = one.requestId;
    phase = 'next_part';
    const two = await page(next, 2, false);
    assert.equal(two.cursor, null);
    if (method === 'find') assert.equal(two.requestId, one.requestId);
    assert.deepEqual(signatures([...one.records, ...two.records]), signatures(expected));
  }
  return { protocol, method, joinMs, metadata, pages };
}

if (import.meta.main) {
  try {
    const [input] = await once(process, 'message');
    process.send({ stats: await inspect(input) });
  } catch {
    process.send({ failed: phase });
  } finally {
    process.disconnect();
  }
}

export async function cold(assistant, input, signal, disconnect) {
  const child = fork(import.meta.filename, [], {
    cwd: assistant, env: {}, signal, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + import.meta.filename],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 22_000);
  try {
    const closed = once(child, 'close');
    let reply;
    let interrupted = false;
    child.on('message', value => {
      if (value?.ready && disconnect && !interrupted) {
        disconnect(true);
        interrupted = true;
        child.send(true);
      } else reply = value;
    });
    child.send({ ...input, disconnect: !!disconnect });
    assert.deepEqual(await closed, [0, null]);
    if (reply?.failed) throw Object.assign(new Error(), { readerStage: reply.failed });
    assert.ok(reply?.stats && interrupted === !!disconnect);
    return reply.stats;
  } finally {
    disconnect?.(false);
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
