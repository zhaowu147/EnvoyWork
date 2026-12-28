// Every cold run loads only the staged assistant and this reader, with no
// publisher objects, cached discovery state, private keys or service modules.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const elapsed = start => Number((performance.now() - start).toFixed(2));
const signature = record => record.signature;
let phase = 'start';

function observe({ index, a, b, pin }, protocol, allowed) {
  const path = protocol === 'http' ? '/v6/search' : '/mcp';
  const counts = { index: 0, a: 0, b: 0, witness: 0, bytes: 0, other: 0, unapproved: 0 };
  const origin = request => 'http://' + request.getHeader('host');
  subscribe('http.client.request.start', ({ request }) => {
    const node = origin(request);
    if (!allowed.has(node)) counts.unapproved++;
    if (node === index && request.path === path) counts.index++;
    else if (node === a && request.path === '/v1/read') counts.a++;
    else if (node === b && request.path === '/v1/read') counts.b++;
    else if (node === pin.node && request.path === '/v7/check') counts.witness++;
    else counts.other++;
  });
  subscribe('http.client.response.finish', ({ request, response }) => {
    if (origin(request) === index && request.path === path) {
      counts.bytes += Number(response.headers['content-length'] ?? 0);
    }
  });
  return () => {
    assert.equal(counts.unapproved, 0);
    const result = { ...counts };
    for (const name of Object.keys(counts)) counts[name] = 0;
    return result;
  };
}

async function inspect(settings) {
  const { assistant, index, a, b, pin, protocol, method, access, expected,
    proof = true, partial = false, repeat = false, term = 'collection', denied } = settings;
  const { joinNetwork } = await import(pathToFileURL(join(assistant, 'assistant/index.mjs')).href);
  const paired = access === 'pair';
  const live = access === 'witness';
  const { node, pair, stamp } = pin;
  const allowed = new Set([index, ...(paired ? [a, b] : []), ...(live ? [node] : [])]);
  const sample = observe(settings, protocol, allowed);
  const options = { allowNode: site => allowed.has(site) };
  if (paired) options.alternatives = [a, b];
  if (live) options.witnesses = [{ node, pair, stamp }];
  if (proof) options.displays = [pin];
  phase = 'join';
  const start = performance.now();
  const network = await joinNetwork(index + (protocol === 'mcp' ? '/mcp' : ''), options);
  assert.equal(network.node, index);
  const joinMs = elapsed(start);
  const discovery = sample();
  assert.equal(discovery.a + discovery.b + discovery.witness, 0);
  assert.equal(discovery.index + discovery.other, (protocol === 'http' ? 1 : 4) + (paired ? 2 : 0));

  const query = method === 'find' ? { must: [[term]] } : { terms: [term] };
  async function page(extra, evidence, count) {
    const began = performance.now();
    const result = await network[method]({ ...query, limit: 5, ...extra });
    const ms = elapsed(began);
    const calls = sample();
    assert.equal(calls.other, 0);
    assert.equal(calls.index, 1);
    assert.ok(calls.bytes > 0);
    assert.equal(calls.a, evidence === 'pair' ? count : 0);
    assert.equal(calls.b, evidence === 'pair' ? count : 0);
    assert.equal(calls.witness, evidence === 'witness' ? count : 0);
    assert.ok(result.node === index && result.scope === 'mesh' && result.coverage === 'local');
    assert.equal(result.records.length, count);
    assert.equal(result.evidence.length, count);
    for (const [i, item] of result.evidence.entries()) {
      if (evidence === 'display') {
        const { at, until, tip } = item.display;
        assert.ok(Number.isSafeInteger(tip) && tip > 0 && at <= Date.now() + 2000);
        assert.equal(until, Math.min(at + 30_000, result.records[i].body.expiresAt ?? Infinity));
        assert.ok(until > Date.now());
      } else assert.equal(item.display, undefined);
      assert.equal(item.witnessed === true, evidence === 'witness');
    }
    return { result, stats: { ms, bytes: calls.bytes, originals: calls.a + calls.b, witness: calls.witness } };
  }

  const evidence = settings.evidence ?? (proof ? 'display' : access);
  async function checkPage(signatures, incomplete) {
    const { result, stats } = await page({}, evidence, signatures.length);
    if (signatures.length) assert.equal(result.status, incomplete ? 'partial' : 'found');
    else assert.ok(['unavailable', 'partial'].includes(result.status));
    assert.equal(result.cursor, null);
    assert.deepEqual(result.records.map(signature).sort(), signatures.toSorted());
    return { result, stats };
  }

  phase = 'first';
  const first = await checkPage(expected, partial);
  const summary = { joinMs, metadata: discovery.index + discovery.other, ...first.stats };
  if (repeat) {
    phase = 'repeat';
    summary.reuse = (await checkPage(expected, partial)).stats;
    if (proof) {
      phase = 'pagination';
      const { result: one } = await page({ limit: 3 }, evidence, 3);
      assert.ok(one.cursor && one.status === 'partial');
      const next = { limit: 3, cursor: one.cursor };
      if (method === 'find') next.requestId = one.requestId;
      const { result: two } = await page(next, evidence, 2);
      assert.ok(two.cursor === null && two.status === 'found');
      if (method === 'find') assert.equal(two.requestId, one.requestId);
      assert.deepEqual([...one.records, ...two.records].map(signature).sort(), expected.toSorted());
      summary.paged = 5;
    }
  }
  if (denied) {
    phase = 'resolve';
    const target = first.result.records.find(record => record.signature === denied);
    assert.ok(target);
    await assert.rejects(network.resolve(target), { code: 'UNAVAILABLE' });
    const calls = sample();
    assert.equal(calls.index + calls.witness + calls.other, 0);
    assert.equal(calls.a, paired ? 1 : 0);
    assert.equal(calls.b, paired ? 1 : 0);
    summary.resolveReads = calls.a + calls.b;
    if (paired) {
      phase = 'known_withdrawal';
      await checkPage(expected.filter(value => value !== denied), true);
      summary.knownBlocked = true;
    }
  }
  return summary;
}

if (import.meta.main) {
  try {
    const [input] = await once(process, 'message');
    const stats = await inspect(input);
    process.send({ stats });
  } catch {
    process.send({ failed: phase });
  } finally {
    process.disconnect();
  }
}

// This child inherits neither the host environment nor access to the server
// stage. Only fixed counters and categories are sent back to the orchestrator.
export async function cold(settings, signal) {
  const { assistant } = settings;
  const child = fork(import.meta.filename, [], {
    env: {}, cwd: assistant, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], signal,
    execArgv: ['--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + import.meta.filename],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 22_000);
  try {
    const closed = once(child, 'close');
    let reply;
    child.once('message', value => { reply = value; });
    child.send(settings);
    assert.deepEqual(await closed, [0, null]);
    if (reply?.failed) throw Object.assign(new Error(), { readerStage: reply.failed });
    assert.ok(reply?.stats);
    return reply.stats;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
