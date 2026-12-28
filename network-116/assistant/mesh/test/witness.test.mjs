import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, signPost, toHead } from '../../../core/index.mjs';
import { parseWitnessRequest } from '../../../core/witness.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { refreshWitness } from '../../../transport/witness.mjs';
import { createWitness } from '../../../witness/service.mjs';
import { openStore } from '../../../witness/store.mjs';
import { joinNetwork } from '../index.mjs';
import { witnessPolicy } from '../witness.mjs';
import { authority } from './display-signer.mjs';
import { permitted, post, query, sites, terms, unavailable } from './sites.mjs';

const token = () => randomBytes(16).toString('base64url');

async function endpoint(t) {
  const state = { stamp: token(), calls: 0, invalid: 0, nonces: new Set() };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = parseWitnessRequest(req.url, JSON.parse(Buffer.concat(chunks).toString()));
      if (req.method !== 'POST' || state.nonces.has(input.nonce)) throw new Error();
      state.nonces.add(input.nonce);
      if (req.url === '/v7/check') state.calls++;
      else if (!state.service) throw new Error();
      const reply = state.service
        ? await state.service.handle(req.url, input)
        : await state.reply(input, res);
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(reply));
    } catch {
      state.invalid++;
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.node = 'http://127.0.0.1:' + server.address().port;
  state.stop = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  t.after(async () => {
    await state.stop();
    assert.equal(state.invalid, 0);
  });
  return state;
}

function hidden(page) {
  assert.equal(page.records.length, 0);
  assert.equal(page.evidence.length, 0);
  assert.ok(['partial', 'unavailable', 'capacity'].includes(page.status));
}

function shown(page, record, witnessed = true) {
  assert.equal(page.status, 'found');
  assert.equal(page.records.length, 1);
  assert.ok(page.records[0].signature === record.signature);
  assert.equal(page.evidence[0].witnessed, witnessed ? true : undefined);
}

async function fixture(t, { connected = false, batchRead = false } = {}) {
  const [entry, a, b] = await sites(t, [
    { neighbors: connected ? [1] : [] }, { peer: 2, batchRead }, { peer: 1, batchRead },
  ]);
  const author = createOwner();
  const record = post(a, author);
  entry.index.merge({ record });
  const w = await endpoint(t);
  w.head = toHead(record);
  w.reply = ({ nonce, stamp }) => ({ nonce, stamp, head: w.head });
  const pin = { pair: a.pair, node: w.node, stamp: w.stamp };
  const options = { ...permitted, witnesses: [pin] };
  return { entry, a, b, author, record, w, options, pin };
}

test('real protected pair, partial publication, confirmation, cold read after shutdown and stale withdrawal', async t => {
  const { entry, a, b, author, record, w } = await fixture(t, { connected: true });
  const path = await mkdtemp(join(tmpdir(), 'ew-witness-'));
  let store;
  t.after(async () => {
    await w.service?.close();
    store?.close();
    await rm(path, { recursive: true, force: true });
  });
  store = openStore({
    path: join(path, 'state'), mode: 'create', node: w.node, a: a.node, b: b.node,
  });
  w.service = createWitness(store);
  const pin = { node: w.node, stamp: store.stamp };
  const key = { pair: a.pair, owner: author.owner, id: record.body.id };
  const options = { ...permitted, witnesses: [{ ...pin, pair: a.pair }] };
  for (const site of [a, b]) {
    await site.stop();
    site.directory.close();
    site.directory = openDirectory({ path: ':memory:', pair: a.pair, witness: pin });
    await site.restart();
  }
  await a.directory.submit(record);
  const isolated = await joinNetwork(entry.node, {
    ...options, allowNode: node => node === entry.node || node === w.node,
  });
  hidden(await isolated.find(query));
  await b.directory.merge({ record });
  assert.ok(await refreshWitness(pin, key));
  const connected = await joinNetwork(entry.node, options);
  shown(await connected.lookup(terms), record, false);
  assert.equal(w.calls, 1);
  await a.stop();
  await b.stop();
  const cold = await joinNetwork(entry.node, options);
  shown(await cold.find(query), record);
  shown(await cold.lookup(terms), record);
  await assert.rejects(cold.resolve(record), unavailable);
  await assert.rejects(cold.select(), unavailable);
  await assert.rejects(cold.select({ mail: true }), unavailable);
  assert.equal(w.calls, 3);
  await a.restart();
  await a.directory.submit(signPost({ action: 'withdraw', ...key, version: 2 }, author.privateKey));
  await a.stop();
  hidden(await cold.find(query));
  hidden(await cold.lookup(terms));
  assert.equal(w.calls, 5);
});

test('only explicit pins, immutable copy, per-read host approval, new challenges and no contact fallback', async t => {
  const { entry, record, w, options, pin, a, b } = await fixture(t);
  const unpinned = await joinNetwork(entry.node, permitted);
  hidden(await unpinned.lookup(terms));
  let approvals = 0;
  let grant = true;
  const network = await joinNetwork(entry.node, {
    ...options,
    allowNode(node) {
      if (node !== w.node) return node === entry.node;
      approvals++;
      return grant;
    },
  });
  assert.equal(w.calls + approvals, 0);
  const expectedStamp = pin.stamp;
  pin.stamp = token();
  pin.node = a.node;
  w.reply = ({ nonce, stamp, pair, owner, id }) => {
    if (stamp !== expectedStamp || pair !== a.pair || owner !== record.body.owner || id !== record.body.id) {
      throw new Error();
    }
    return { nonce, stamp, head: w.head };
  };
  const first = await network.find(query);
  shown(first, record);
  shown(await network.find({ ...query, requestId: first.requestId }), record);
  shown(await network.lookup(terms), record);
  grant = 'true';
  hidden(await network.find(query));
  hidden(await network.lookup(terms));
  assert.equal(w.calls, 3);
  assert.equal(approvals, 5);
  await assert.rejects(network.resolve(record), unavailable);
  await assert.rejects(network.select(), unavailable);
  assert.equal(w.calls, 3);
  assert.equal(a.requests + b.requests, 0);
  await w.stop();
  grant = true;
  hidden(await network.lookup(terms));
});

test('malformed, ambiguous or excessive local policies fail before discovery or host callbacks', async t => {
  const { entry, w, pin } = await fixture(t);
  let calls = 0;
  const allowNode = () => { calls++; return true; };
  const accessor = { ...pin, get stamp() { calls++; return token(); } };
  for (const witnesses of [
    {}, undefined, null, Array(1), Array(33).fill(pin), [pin, pin], [accessor],
    [{ ...pin, node: pin.node + '/' }], [{ ...pin, node: 'http://example.invalid' }],
    [{ ...pin, stamp: pin.stamp.slice(0, -1) + 'B' }], [{ ...pin, pair: pin.pair + '=' }],
    [{ ...pin, key: 'not-allowed' }], [{ node: w.node, stamp: w.stamp }],
  ]) {
    await assert.rejects(joinNetwork(entry.node, { allowNode, witnesses }), { code: 'INVALID_INPUT' });
  }
  assert.equal(calls + w.calls + entry.requests, 0);
});

test('a replay, changed instance, wrong key, malformed head or null cannot reuse a previous success', async t => {
  const { entry, record, author, w, options, a } = await fixture(t);
  const network = await joinNetwork(entry.node, options);
  let saved;
  w.reply = ({ nonce, stamp }) => (saved = { nonce, stamp, head: w.head });
  shown(await network.find(query), record);
  const changed = post(a, author, { id: 'other' });
  for (const corrupt of [
    () => saved, reply => ({ ...reply, stamp: token() }), reply => ({ ...reply, head: null }),
    reply => ({ ...reply, head: toHead(changed) }), reply => ({ ...reply, head: toHead(post(a)) }),
    reply => ({ ...reply, head: { ...w.head, version: 3 } }), reply => ({ ...reply, extra: true }),
  ]) {
    w.reply = ({ nonce, stamp }) => corrupt({ nonce, stamp, head: w.head });
    hidden(await network.find(query));
    hidden(await network.lookup(terms));
  }
  w.reply = ({ nonce, stamp }) => ({ nonce, stamp, head: w.head });
  shown(await network.lookup(terms), record);
});

for (const change of ['newer', 'fork', 'withdrawal', 'expired']) {
  test('a signed ' + change + ' head prevents rollback even through restored originals', async t => {
    const { entry, record, author, w, a, b, options } = await fixture(t, { connected: true });
    for (const site of [a, b]) site.directory.submit(record);
    await a.stop();
    await b.stop();
    const network = await joinNetwork(entry.node, options);
    const changed = change === 'withdrawal'
      ? signPost({ action: 'withdraw', pair: a.pair, owner: author.owner, id: record.body.id, version: 2 },
        author.privateKey)
      : post(a, author, { text: '民宿 変更', version: change === 'fork' ? 1 : 2,
        expiresAt: change === 'expired' ? Date.now() - 1000 : null });
    w.head = toHead(changed);
    hidden(await network.find(query));
    w.head = toHead(record);
    hidden(await network.lookup(terms));
    await a.restart();
    await b.restart();
    await network.refresh();
    hidden(await network.find(query));
    await assert.rejects(network.resolve(record));
    assert.equal(w.calls, 1);
  });
}

for (const batchRead of [false, true]) {
  test('live original vetoes, single survivor and hot outage with batch=' + batchRead, async t => {
    const { entry, a, b, author, w, record, options } = await fixture(t, { connected: true, batchRead });
    const network = await joinNetwork(entry.node, options);
    a.directory.submit(record);
    hidden(await network.find(query));
    assert.equal(w.calls, 0);
    b.directory.submit(record);
    shown(await network.find(query), record, false);
    await b.stop();
    shown(await network.find(query), record);
    await assert.rejects(network.resolve(record), unavailable);
    assert.equal(w.calls, 1);
    await a.stop();
    shown(await network.find(query), record);
    shown(await network.lookup(terms), record);
    assert.equal(w.calls, 3);
    await a.restart();
    await network.refresh();
    shown(await network.find(query), record);
    a.directory.submit(post(a, author, { version: 2, text: '更新' }));
    hidden(await network.find(query));
    await a.stop();
    await network.refresh();
    hidden(await network.lookup(terms));
    assert.equal(w.calls, 4);
  });
}

test('mixed page keeps only the verified original and does not refill from a stale copy', async t => {
  const { entry, a, w, record, options } = await fixture(t);
  entry.index.merge({ record: post(a) });
  const network = await joinNetwork(entry.node, options);
  for (const page of [await network.find(query), await network.lookup(terms)]) {
    assert.equal(page.records.length, 1);
    assert.equal(page.status, 'partial');
    assert.ok(page.records[0].signature === record.signature);
  }
  assert.equal(w.calls, 4);
});

test('a malformed read or batch at a reachable original is not an invitation to check the witness', async t => {
  const { entry, a, b, w, record, options } = await fixture(t, { connected: true, batchRead: true });
  for (const site of [a, b]) site.directory.submit(record);
  const network = await joinNetwork(entry.node, options);
  // Damage only the reply. A fresh availability check still identifies the
  // responding service. No missing row may trigger a single-key replay.
  let broken = 0;
  a.server.prependListener('request', (req, res) => {
    if (req.url !== '/v1/read') return;
    const end = res.end.bind(res);
    res.end = (chunk, ...args) => {
      broken++;
      return end(chunk.toString().replace('"local"', '"other"'), ...args);
    };
  });
  hidden(await network.find(query));
  hidden(await network.lookup(terms));
  assert.equal(broken, 2);
  assert.equal(w.calls, 0);
  assert.equal(a.reads + b.reads, 4);
  assert.equal(a.requests, b.requests + 2);
});

test('a live conflict or withdrawal on one arm vetoes fresh checks through a later outage', async t => {
  for (const conflict of [true, false]) {
    const { entry, a, b, author, w, record, options } = await fixture(t, { connected: true, batchRead: true });
    for (const site of [a, b]) site.directory.submit(record);
    const network = await joinNetwork(entry.node, options);
    await a.stop();
    if (conflict) {
      b.directory.merge({ record: post(b, author, { text: '同版变化' }) });
    } else {
      b.directory.submit(signPost({
        action: 'withdraw', pair: b.pair, owner: author.owner, id: record.body.id, version: 2,
      }, author.privateKey));
    }
    hidden(await network.find(query));
    await b.stop();
    await network.refresh();
    hidden(await network.lookup(terms));
    assert.equal(w.calls, 0);
  }
});

test('a valid late check cannot overrule a newer signed observation in the same instance', { timeout: 6000 }, async t => {
  const { entry, w, a, author, options } = await fixture(t);
  const network = await joinNetwork(entry.node, options);
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.reply = async ({ nonce, stamp }) => {
    if (w.calls === 1) {
      first.resolve();
      await release.promise;
      return { nonce, stamp, head: w.head };
    }
    return { nonce, stamp, head: toHead(post(a, author, { version: 2 })) };
  };
  const late = network.find(query);
  await first.promise;
  try {
    hidden(await network.lookup(terms));
  } finally {
    release.resolve();
  }
  hidden(await late);
  assert.equal(w.calls, 2);
});

test('four live witness calls per group across refresh, no waiting backlog, then fresh recovery', { timeout: 6000 }, async t => {
  const { entry, record, w, options } = await fixture(t);
  const network = await joinNetwork(entry.node, options);
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.reply = async ({ nonce, stamp }) => {
    if (w.calls === 4) ready.resolve();
    await release.promise;
    return { nonce, stamp, head: w.head };
  };
  const active = Array.from({ length: 4 }, () => network.find(query));
  await ready.promise;
  try {
    await network.refresh();
    const overloaded = await network.find(query);
    hidden(overloaded);
    assert.equal(overloaded.status, 'capacity');
    assert.equal(w.calls, 4);
  } finally {
    release.resolve();
  }
  for (const page of await Promise.all(active)) shown(page, record);
  shown(await network.lookup(terms), record);
  assert.equal(w.calls, 5);
});

function observeChecks(t) {
  const events = [];
  const feed = channel('envoywork.witness');
  const collect = event => {
    if (event.operation === 'check') events.push(event);
  };
  feed.subscribe(collect);
  t.after(() => feed.unsubscribe(collect));
  return events;
}

test('one pre-header interruption gets one serial fresh challenge within the same host grant', async t => {
  const { entry, w, record, options } = await fixture(t);
  const events = observeChecks(t);
  let grants = 0;
  options.allowNode = node => node === entry.node || (node === w.node && ++grants === 1);
  const network = await joinNetwork(entry.node, options);
  const reply = w.reply;
  let first;
  let serial = false;
  w.reply = (input, res) => {
    if (w.calls === 1) {
      first = res.socket;
      return res.destroy();
    }
    serial = first !== res.socket && first.destroyed && events.length === 1;
    return reply(input);
  };
  shown(await network.find(query), record);
  assert.equal(w.calls, 2);
  assert.equal(w.nonces.size, 2);
  assert.ok(serial);
  assert.equal(grants, 1);
  assert.deepEqual(events.map(e => [e.attempt, e.retry]), [[1, 'start'], [2, 'none']]);
  hidden(await network.lookup(terms));
  assert.equal(grants, 2);
  assert.equal(w.calls, 2);
});

test('two stalled attempts cannot reuse success, retry in the background or prevent a later check',
  { timeout: 6000 }, async t => {
    const { entry, w, record, options } = await fixture(t);
    let grants = 0;
    options.allowNode = node => {
      if (node === w.node) grants++;
      return true;
    };
    const network = await joinNetwork(entry.node, options);
    const reply = w.reply;
    shown(await network.find(query), record);
    const events = observeChecks(t);
    const release = Promise.withResolvers();
    w.reply = async input => {
      await release.promise;
      return reply(input);
    };
    try {
      hidden(await network.lookup(terms));
      assert.equal(w.calls, 3);
      assert.equal(w.nonces.size, 3);
      assert.equal(grants, 2);
      assert.deepEqual(events.map(e => [e.attempt, e.retry]), [[1, 'start'], [2, 'none']]);
    } finally {
      release.resolve();
    }
    await delay(100);
    assert.equal(w.calls, 3);
    w.reply = reply;
    shown(await network.lookup(terms), record);
    assert.equal(grants, 3);
    assert.equal(w.calls, 4);
  });

test('a partial witness response is final, even after a previously verified result', async t => {
  const { entry, w, record, options } = await fixture(t);
  const network = await joinNetwork(entry.node, options);
  shown(await network.lookup(terms), record);
  const events = observeChecks(t);
  w.reply = async (_input, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    await new Promise(resolve => res.write('{"head":', resolve));
    await delay(20);
    res.destroy();
  };
  hidden(await network.find(query));
  assert.equal(w.calls, 2);
  assert.ok(events[0].headersMs !== null && events[0].retry === 'none');
});

test('host authorization consumes the item clock and no transport survives its deadline',
  { timeout: 6000 }, async t => {
    const { entry, w, options } = await fixture(t);
    const events = observeChecks(t);
    options.allowNode = async node => {
      if (node === w.node) await delay(750);
      return true;
    };
    const network = await joinNetwork(entry.node, options);
    const release = Promise.withResolvers();
    w.reply = async (_input, res) => {
      if (w.calls === 1) return res.destroy();
      await release.promise;
    };
    try {
      hidden(await network.find(query));
      // Allow the transport's own timer and close event to run, but not the
      // extra 550 ms it would have without the host's earlier absolute cutoff.
      await delay(120);
      assert.equal(w.calls, 2);
      assert.deepEqual(events.map(e => e.attempt), [1, 2]);
      assert.equal(events.at(-1).outcome, 'timeout');
      assert.ok(events.at(-1).totalMs < 2600);
    } finally {
      release.resolve();
    }
  });

test('a shorter page cutoff bars both recovery and a late permission grant', async t => {
  const { w, pin, record, options } = await fixture(t);
  const events = observeChecks(t);
  const { pair, owner, id } = record.body;
  let wait = 0;
  const checks = witnessPolicy(options, async () => {
    await delay(wait);
    return true;
  });
  const check = checks.get(pin.pair);
  w.reply = (_input, res) => res.destroy();
  assert.equal(await check({ pair, owner, id }, performance.now() + 350), null);
  assert.equal(w.calls, 1);
  assert.equal(events[0].retry, 'budget');
  wait = 100;
  assert.equal(await check({ pair, owner, id }, performance.now() + 30), null);
  await delay(130);
  assert.equal(w.calls, 1);
});

for (const method of ['find', 'lookup']) {
  test(method + ' shares the index remainder with the witness while the other group stays visible', async t => {
    const [entry, a, , c] = await sites(t, [
      { display: () => null }, { peer: 2 }, { peer: 1 }, { peer: 4 }, { peer: 3 },
    ]);
    const author = createOwner();
    const live = post(a, author);
    const other = post(c, author);
    const { pin, sign } = authority(c.pair);
    const [proof] = sign([other]);
    entry.display = row => row.signature === other.signature ? proof : null;
    entry.index.merge({ record: live });
    entry.index.merge({ record: other });
    const w = await endpoint(t);
    const now = performance.now.bind(performance);
    let offset = 0;
    t.mock.method(performance, 'now', () => now() + offset);
    let lag = true;
    let grants = 0;
    w.reply = ({ nonce, stamp }) => {
      if (lag) offset += 900;
      return { nonce, stamp, head: toHead(live) };
    };
    const network = await joinNetwork(entry.node + (method === 'find' ? '/' : '/mcp'), {
      displays: [pin], witnesses: [{ pair: a.pair, node: w.node, stamp: w.stamp }],
      allowNode(node) {
        if (node === w.node) {
          grants++;
          // Under the one-second permission cap, but out of page time.
          if (lag && method === 'find') offset += 900;
        }
        return node === entry.node || node === w.node;
      },
    });
    const lookup = () => method === 'find'
      ? network.find({ ...query, owner: author.owner }) : network.lookup(terms);
    // Simulate 7.4 s at the index. In the second case the grant is timely,
    // but the verified witness response itself arrives beyond the cutoff.
    entry.server.prependOnceListener('request', () => { offset += 7400; });
    const partial = await lookup();
    assert.equal(grants, 1);
    assert.equal(w.calls, method === 'find' ? 0 : 1);
    assert.equal(partial.status, 'partial');
    assert.ok(partial.records.length === 1 && partial.records[0].signature === other.signature);
    assert.equal(partial.evidence[0].display?.tip, 1);
    lag = false;
    const fresh = await lookup();
    assert.equal(fresh.status, 'found');
    assert.equal(fresh.records.length, 2);
    assert.ok(fresh.records.every((row, i) => row.signature === live.signature
      ? fresh.evidence[i].witnessed === true : fresh.evidence[i].display?.tip === 1));
    assert.equal(grants, 2);
    assert.equal(w.calls, method === 'find' ? 1 : 2);
    assert.equal(entry.searches, 2);
    assert.equal(a.requests + c.requests, 0);
    assert.equal(partial.records.length, 1);
  });
}
