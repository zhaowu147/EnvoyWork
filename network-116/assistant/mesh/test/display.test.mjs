import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { fixture as chatFixture } from '../../chat/test/fixture.mjs';
import { connectMeshNode } from '../../connection/index.mjs';
import { checkPair } from '../../pair/index.mjs';
import { displayPolicy } from '../display.mjs';
import { joinNetwork } from '../index.mjs';
import { authority } from './display-signer.mjs';
import { permitted, post, query, sites, terms, unavailable } from './sites.mjs';

const random = size => randomBytes(size).toString('base64url');

async function fixture(t, { count = 2, online = false, batch = false, fields, enabled = true } = {}) {
  const paths = new Map();
  const display = enabled ? row => paths.get(row.signature) ?? null : undefined;
  const [entry, a, b] = await sites(t, [
    { neighbors: online ? [1] : [], display },
    { peer: 2, batchRead: batch }, { peer: 1, batchRead: batch },
  ]);
  const { pin, sign } = authority(a.pair);
  const authors = Array.from({ length: count }, () => createOwner());
  const rows = authors.map((author, i) => post(a, author, fields?.(i)));
  for (const record of rows) {
    entry.index.merge({ record });
    a.directory.submit(record);
    b.directory.merge({ record });
  }
  const proofs = sign(rows);
  rows.forEach((r, i) => paths.set(r.signature, proofs[i]));
  const options = { ...permitted, displays: [pin] };
  return { entry, a, b, authors, rows, paths, proofs, pin, sign, options };
}

function hidden(result) {
  assert.equal(result.records.length, 0);
  assert.equal(result.evidence.length, 0);
  assert.ok(['partial', 'unavailable'].includes(result.status));
}

function hits(result, count, tip) {
  assert.equal(result.records.length, count);
  assert.equal(result.evidence.length, count);
  for (const { display, witnessed } of result.evidence) {
    assert.equal(display?.tip, tip);
    assert.deepEqual(Object.keys(display).sort(), ['at', 'tip', 'until']);
    assert.equal(witnessed, undefined);
  }
}

test('only independent, non-overlapping pins with matching live witness identities can be configured', async t => {
  const { entry, pin } = await fixture(t);
  const witness = { node: pin.node, pair: pin.pair, stamp: pin.stamp };
  const before = entry.requests;
  for (const options of [
    { displays: undefined }, { displays: [pin, pin] }, { displays: [{ ...pin, key: false }] },
    { displays: [{ ...pin, extra: 1 }] }, { displays: [{ ...pin, stamp: random(32) }] },
    { displays: [{ ...pin, node: pin.node + '/other' }] },
    { displays: Array.from({ length: 33 }, () => ({ ...pin, pair: random(32) })) },
    { displays: [pin], witnesses: [{ ...witness, stamp: random(16) }] },
    { displays: [pin], witnesses: [{ ...witness, node: entry.node }] },
  ]) {
    await assert.rejects(joinNetwork(entry.node, { ...permitted, ...options }), { code: 'INVALID_INPUT' });
  }
  assert.equal(entry.requests, before);
});

test('invalid paths cannot authorize a display, but a valid newer signed root vetoes older evidence', async () => {
  const pair = random(32);
  const { pin, sign } = authority(pair);
  const records = [post({ pair }), post({ pair })];
  const policy = displayPolicy({ displays: [pin] });
  const run = async proofs => {
    const result = await policy.search(async () => ({ records: structuredClone(records), proofs }), {}, Infinity);
    return result.records.map(record => policy.offer(record));
  };
  const good = sign(records);
  const [old] = await run(good);
  assert.ok(policy.current(pair, old));
  const altered = sign(records, 3);
  const [bad, declined] = await run([altered[1], false]);
  assert.equal(bad, undefined);
  assert.equal(declined, false);
  assert.ok(!policy.current(pair, old));
  const [newer] = await run(altered);
  assert.ok(policy.current(pair, newer));
  const fork = sign([records[1]], 3);
  await run([null, fork[0]]);
  assert.ok(!policy.current(pair, newer));
  assert.ok(!policy.current(pair, (await run(altered))[0]));
  assert.ok(policy.current(pair, (await run(sign(records, 4)))[0]));
});

for (const route of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  test('cold lookup and people pages use only the approved index, without a live witness via ' + route, async t => {
    const { a, b, entry, pin, options, rows } = await fixture(t, { count: 4 });
    const calls = [];
    const network = await joinNetwork(entry.node + route, {
      ...options, witnesses: [{ pair: pin.pair, node: pin.node, stamp: pin.stamp }],
      allowNode(node) { calls.push(node); return node === entry.node; },
    });
    const before = entry.requests;
    const first = await network.find({ ...query, limit: 2 });
    hits(first, 2, 4);
    assert.ok(first.cursor);
    const retry = await network.find({ ...query, requestId: first.requestId, limit: 2 });
    assert.ok(JSON.stringify(first) === JSON.stringify(retry));
    const last = await network.find({ ...query, requestId: first.requestId, cursor: first.cursor, limit: 2 });
    hits(last, 2, 4);
    assert.equal(new Set([...first.records, ...last.records].map(r => r.signature)).size, 4);
    const page = await network.lookup({ ...terms, limit: 2 });
    hits(page, 2, 4);
    assert.ok(page.cursor);
    hits(await network.lookup({ ...terms, limit: 2, cursor: page.cursor }), 2, 4);
    assert.equal(entry.requests - before, 5);
    assert.equal(a.requests + b.requests, 0);
    assert.ok(calls.every(node => node === entry.node));
    await assert.rejects(network.resolve(rows[0]), unavailable);
    await assert.rejects(network.select({ mail: true }), unavailable);
  });
}

for (const route of ['/', '/mcp']) {
  test('mixed page skips verified and explicitly declined keys, keeps only missing keys in live reads via ' + route, async t => {
    const f = await fixture(t, { count: 5, online: true, batch: true });
    const { entry, a, b, rows, paths, options } = f;
    const network = await joinNetwork(entry.node + route, options);
    paths.set(rows[0].signature, false);
    paths.delete(rows[1].signature);
    paths.set(rows[2].signature, f.proofs[1]);
    for (const [method, input, requests] of [['find', query, 1], ['lookup', terms, 2]]) {
      const before = [a.requests, b.requests, a.reads, b.reads];
      const result = await network[method](input);
      assert.equal(result.status, 'partial');
      assert.equal(result.records.length, 4);
      assert.ok(result.records.every(r => r.signature !== rows[0].signature));
      assert.equal(result.evidence.filter(e => e.display).length, 2);
      assert.deepEqual([a.requests, b.requests, a.reads, b.reads].map((n, i) => n - before[i]),
        [requests, requests, 2, 2]);
    }
    paths.set(rows[0].signature, f.proofs[0]);
    const now = await network.lookup(terms);
    assert.equal(now.records.length, 5);
    assert.ok(now.records.some((r, i) => r.signature === rows[0].signature && now.evidence[i].display));
  });
}

test('disabled or unadvertised options never extend the wire, including a non-mesh search', async t => {
  const { entry, options } = await fixture(t, { enabled: false, online: true });
  const old = await connectMeshNode(entry.node);
  assert.equal(old.display, undefined);
  await assert.rejects(old.meshSearch({ ...terms, display: 1 }), { code: 'UNSUPPORTED' });
  await assert.rejects(old.search({ ...terms, display: 1 }), { code: 'INVALID_INPUT' });
  const legacy = await joinNetwork(entry.node, options);
  assert.ok((await legacy.find(query)).evidence.every(e => !e.display));
  const newer = await fixture(t, { online: true });
  const channel = await connectMeshNode(newer.entry.node + '/mcp');
  assert.equal(channel.display, 1);
  for (const display of [true, 0, null, '1']) {
    await assert.rejects(channel.meshSearch({ ...terms, display }), { code: 'INVALID_INPUT' });
  }
  assert.ok(!Object.hasOwn(await channel.meshSearch(terms), 'proofs'));
  assert.equal((await channel.meshSearch({ ...terms, display: 1 })).proofs.length, 2);
  const normal = await joinNetwork(newer.entry.node, permitted);
  const result = await normal.lookup(terms);
  assert.ok(result.records.length === 2 && result.evidence.every(e => !e.display));
  assert.equal(newer.a.reads + newer.b.reads, 4);
});

test('one page learns the highest signed tip before reading, then retains it through refresh and method changes', async t => {
  const { entry, rows, paths, options, sign, proofs } = await fixture(t);
  const network = await joinNetwork(entry.node, options);
  paths.set(rows[1].signature, sign(rows, 3)[1]);
  const first = await network.find(query);
  hits(first, 1, 3);
  assert.ok(first.records[0].signature === rows[1].signature);
  assert.equal(first.status, 'partial');
  paths.set(rows[1].signature, proofs[1]);
  await network.refresh();
  hidden(await network.lookup(terms));
  const newer = sign(rows, 4);
  paths.set(rows[0].signature, newer[0]);
  paths.set(rows[1].signature, sign([rows[1]], 4)[0]);
  hidden(await network.find(query));
  paths.set(rows[1].signature, newer[1]);
  hidden(await network.lookup(terms));
  rows.forEach((record, i) => paths.set(record.signature, sign(rows, 5)[i]));
  hits(await network.lookup(terms), 2, 5);
});

test('a mixed page cannot return a proof that expired while the missing key was checked', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { entry, rows, paths, options, a } = await fixture(t, { online: true, batch: true });
  paths.delete(rows[1].signature);
  let pending = false;
  const network = await joinNetwork(entry.node, {
    ...options,
    allowNode(node) {
      if (pending && node === a.node) {
        pending = false;
        t.mock.timers.tick(30_000);
      }
      return true;
    },
  });
  pending = true;
  const page = await network.find(query);
  assert.equal(page.status, 'partial');
  assert.ok(page.records.length === 1 && page.records[0].signature === rows[1].signature);
  assert.ok(!page.evidence[0].display);
  assert.equal(a.reads, 1);
});

test('cross-request live withdrawal or signed edit takes precedence over an in-flight proof', async t => {
  for (const action of ['withdraw', 'edit']) {
    const f = await fixture(t, { online: true, batch: true });
    const { entry, authors, rows, paths, options, a, b } = f;
    const [row, second] = rows;
    paths.delete(second.signature);
    let pause = false;
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const network = await joinNetwork(entry.node, {
      ...options,
      async allowNode(node) {
        if (pause && node === b.node) {
          pause = false;
          started.resolve();
          await resume.promise;
        }
        return true;
      },
    });
    const sources = await network.select();
    const { owner, id, pair } = row.body;
    const next = action === 'withdraw'
      ? signPost({ action, owner, id, pair, version: 2 }, authors[0].privateKey)
      : post(a, authors[0], { version: 2, text: '已更改' });
    pause = true;
    const pending = network.find(query);
    await started.promise;
    try {
      a.directory.submit(next);
      await checkPair(sources, { owner, id });
    } finally { resume.resolve(); }
    const page = await pending;
    assert.ok(page.records.length === 1 && page.records[0].signature === second.signature);
    await network.refresh();
    const reloaded = await network.lookup(terms);
    assert.ok(reloaded.records.length === 1 && reloaded.records[0].signature === second.signature);
    assert.ok(!reloaded.evidence[0].display);
  }
});

test('original expiry and signed expiry never move on retry, refresh, a new assistant or a rolled-back clock', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { entry, options } = await fixture(t, {
    fields: i => ({ expiresAt: i ? null : now + 5000 }),
  });
  const network = await joinNetwork(entry.node, options);
  const first = await network.find(query);
  hits(first, 2, 2);
  assert.deepEqual(first.evidence.map(e => e.display.until).sort(), [now + 5000, now + 30_000]);
  t.mock.timers.tick(5000);
  const retry = await network.find({ ...query, requestId: first.requestId });
  hits(retry, 1, 2);
  assert.equal(retry.evidence[0].display.until, now + 30_000);
  await network.refresh();
  t.mock.timers.tick(25_000);
  hidden(await network.lookup(terms));
  hidden(await (await joinNetwork(entry.node, options)).find(query));
  t.mock.timers.setTime(now + 15_000);
  hidden(await network.find(query));
});

test('incorrect identity, expiry, changed signature or path cannot bypass a missing live group', async t => {
  const { entry, pin, rows, paths, sign, options, proofs } = await fixture(t, { count: 1 });
  const network = await joinNetwork(entry.node, options);
  const [record] = rows;
  const other = { ...pin, stamp: random(16) };
  for (const proof of [
    sign(rows, 1, Date.now(), other)[0],
    sign(rows, 1, Date.now() - 30_000)[0],
    sign(rows, 1, Date.now() + 15_000)[0],
    { ...proofs[0], seal: { ...proofs[0].seal, signature: random(64) } },
    { ...proofs[0], siblings: [random(32), ...proofs[0].siblings.slice(1)] },
  ]) {
    paths.set(record.signature, proof);
    hidden(await network.lookup(terms));
  }
  paths.set(record.signature, proofs[0]);
  hits(await network.find(query), 1, 1);
  paths.delete(record.signature);
  hidden(await network.find(query));
});

test('an original reporting conflict after display blocks that same version on future pages', async t => {
  const { entry, a, authors, rows, options } = await fixture(t, { count: 1, online: true });
  const network = await joinNetwork(entry.node, options);
  hits(await network.find(query), 1, 1);
  const fork = post(a, authors[0], { text: '京都民宿 中日双语 另一版' });
  assert.throws(() => a.directory.submit(fork), { code: 'CONFLICT' });
  await assert.rejects(network.resolve(rows[0]), unavailable);
  hidden(await network.lookup(terms));
  await network.refresh();
  hidden(await network.find(query));
});

for (const retry of [false, true]) {
  test('a still-valid public proof cannot authorize ' + (retry ? 'retry' : 'first contact') + ' after withdrawal', async t => {
    const { a, b, record, ask, flags, directories } = await chatFixture(t);
    const { pair, owner, id } = record.body;
    const { pin, sign } = authority(pair);
    const [proof] = sign([record]);
    const [entry] = await sites(t, [{ display: () => proof }]);
    entry.index.merge({ record });
    let sent;
    if (retry) {
      for (const flag of flags) flag.skip = 'put';
      sent = await a.chat().ask(ask);
      assert.equal(sent.status, 'unknown');
      for (const flag of flags) flag.skip = null;
    }
    directories[0].submit(b.host.sign({ pair, owner, id, action: 'withdraw', version: 2 }));
    // Simulate a cold reader and an index that has not received the change.
    const network = await joinNetwork(entry.node, { ...permitted, displays: [pin] });
    const page = await network.lookup(terms);
    hits(page, 1, 1);
    await assert.rejects(network.resolve(page.records[0]), unavailable);
    const before = flags.map(flag => flag.puts.length);
    const action = retry ? a.chat().retry(sent.mid) : a.chat().ask({ ...ask, record: page.records[0] });
    await assert.rejects(action, unavailable);
    assert.deepEqual(flags.map(flag => flag.puts.length), before);
    assert.equal((await b.chat().receive()).letters.length, 0);
  });
}

for (const method of ['find', 'lookup']) {
  test(method + ' checks the final proof tip again after a concurrent search completes', async t => {
    const f = await fixture(t, { online: true, batch: true });
    const { entry, rows, paths, sign, options, a, b } = f;
    paths.delete(rows[1].signature);
    let pause = false;
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const network = await joinNetwork(entry.node, {
      ...options,
      async allowNode(node) {
        if (pause && (node === a.node || node === b.node)) {
          started.resolve();
          await resume.promise;
        }
        return true;
      },
    });
    pause = true;
    const pending = method === 'find' ? network.find(query) : network.lookup(terms);
    await started.promise;
    try {
      const before = a.requests + b.requests;
      const next = sign(rows, 3);
      rows.forEach((record, i) => paths.set(record.signature, next[i]));
      const concurrent = await (method === 'find' ? network.lookup(terms) : network.find(query));
      hits(concurrent, 2, 3);
      assert.equal(a.requests + b.requests, before);
    } finally { resume.resolve(); }
    const first = await pending;
    assert.equal(first.status, 'partial');
    assert.ok(first.records.length === 1 && first.records[0].signature === rows[1].signature);
    assert.ok(!first.evidence[0].display);
  });
}

test('an all-positive page makes one search and zero original reads, while resolve always makes two', async t => {
  const { entry, a, b, pin, rows, options } = await fixture(t, { count: 5, online: true, batch: true });
  const { node, pair, stamp } = pin;
  let checks = 0;
  const network = await joinNetwork(entry.node, {
    ...options, witnesses: [{ node, pair, stamp }],
    allowNode(origin) { if (origin === node) checks++; return origin !== node; },
  });
  pin.key = createOwner().owner;
  const before = [entry.requests, a.requests, b.requests];
  hits(await network.find(query), 5, 5);
  hits(await network.lookup(terms), 5, 5);
  assert.deepEqual([entry.requests, a.requests, b.requests].map((n, i) => n - before[i]), [2, 0, 0]);
  assert.equal(checks, 0);
  await network.resolve(rows[0]);
  assert.equal(a.reads, 1);
  assert.equal(b.reads, 1);
});

test('an explicit veto alone never asks a reachable stale pair or authorizes a live witness check', async t => {
  const { entry, a, b, pin, rows, paths, options } = await fixture(t, { online: true, batch: true });
  const { node, pair, stamp } = pin;
  let checks = 0;
  const network = await joinNetwork(entry.node, {
    ...options, witnesses: [{ node, pair, stamp }],
    allowNode(origin) { if (origin === node) checks++; return origin !== node; },
  });
  for (const record of rows) paths.set(record.signature, false);
  const before = a.requests + b.requests;
  hidden(await network.find(query));
  hidden(await network.lookup(terms));
  assert.equal(a.requests + b.requests, before);
  assert.equal(checks, 0);
  paths.clear();
  const now = await network.find(query);
  assert.equal(now.records.length, 2);
  assert.ok(now.evidence.every(e => !e.display));
  assert.equal(a.requests + b.requests - before, 2);
});

test('local lookup checkedAt moves on reread without changing the signed as-of or cutoff', async t => {
  const at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const { entry, options } = await fixture(t, { count: 1 });
  const network = await joinNetwork(entry.node, options);
  const [first] = (await network.lookup(terms)).evidence;
  assert.equal(first.checkedAt, at);
  assert.deepEqual(first.display, { at, until: at + 30_000, tip: 1 });
  t.mock.timers.tick(20_000);
  await network.refresh();
  const [again] = (await network.lookup(terms)).evidence;
  assert.equal(again.checkedAt, at + 20_000);
  assert.deepEqual(again.display, first.display);
  assert.equal(again.display.until - again.checkedAt, 10_000);
  t.mock.timers.tick(10_000);
  hidden(await network.lookup(terms));
});
