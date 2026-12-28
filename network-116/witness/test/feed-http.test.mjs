import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createDisplayTree, verifyDisplay, verifyProof } from '../../core/display.mjs';
import { feedItem, feedKey, verifyFeed } from '../../core/feed.mjs';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { readDisplayFeed, readFeed } from '../../transport/feed.mjs';
import { observeWitness, readWitness, refreshWitness } from '../../transport/witness.mjs';

const source = resolve(import.meta.dirname, '../..');
const nonce = () => randomBytes(16).toString('base64url');
const route = '/v8/feed';
const displayRoute = '/v9/feed';
const roots = ['--display-roots', 'on'];
const initial = { mode: 'delta', after: 0, base: 0 };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'feed-http-')));
  const data = join(root, 'data');
  mkdirSync(data, { mode: 0o700 });
  const file = join(root, 'identity');
  const { privateKey } = createOwner();
  const pem = { format: 'pem', type: 'pkcs8' };
  writeFileSync(file, privateKey.export(pem), { mode: 0o600 });
  writeFileSync(file + '-other', createOwner().privateKey.export(pem), { mode: 0o600 });
  const key = feedKey(privateKey);
  const children = new Set();
  const sites = [];
  const replies = { head: null, calls: 0 };
  t.after(async () => {
    for (const child of children) {
      const stopped = once(child, 'close');
      child.kill('SIGKILL');
      await stopped;
    }
    for (const site of sites) {
      site.closeAllConnections();
      await new Promise(done => site.close(done));
    }
    rmSync(root, { recursive: true, force: true });
  });
  // Only synthetic v7 refreshes contact these two independent loopback sites.
  async function origin() {
    const site = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks));
      if (req.url !== '/v7/head' || req.method !== 'POST' || input.witness !== node) {
        return res.writeHead(400).end();
      }
      replies.calls++;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ stamp: input.stamp, nonce: input.nonce, head: replies.head }));
    });
    sites.push(site);
    return listen(site);
  }
  const a = await origin();
  const b = await origin();
  const pair = pairId(a, b);
  const held = createServer();
  const node = await listen(held);
  const { port } = held.address();
  await new Promise(done => held.close(done));

  async function start(mode = 'create', identity = file, refused = false, extra = []) {
    const flags = ['--permission', '--allow-fs-read=' + source, '--allow-fs-read=' + data,
      '--allow-fs-write=' + data];
    if (identity) flags.push('--allow-fs-read=' + identity);
    const args = ['witness/server.mjs', '--mode', mode, '--origin', node, '--port', String(port),
      '--db', join(data, 'fresh'), '--a', a, '--b', b];
    if (identity) args.push('--feed-key', identity);
    args.push(...extra);
    const child = spawn(process.execPath, [...flags, ...args],
      { cwd: source, env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 14000, killSignal: 'SIGKILL' });
    children.add(child);
    const closed = once(child, 'close');
    child.once('close', () => children.delete(child));
    const lines = createInterface({ input: child.stdout });
    const output = [];
    let errors = '';
    lines.on('line', line => output.push(line));
    child.stderr.on('data', data => { errors += data; });
    const first = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
    if (refused) {
      assert.ok(!first && (await closed)[0] === 1 && errors === 'UNAVAILABLE\n');
      return;
    }
    assert.ok(first, 'witness failed to start');
    const info = JSON.parse(first[0]);
    assert.deepEqual(Object.keys(info), ['stamp']);
    assert.ok(/^[A-Za-z0-9_-]{21}[AQgw]$/.test(info.stamp));
    const pin = { node, pair, key, stamp: info.stamp };
    const v7 = { node, stamp: pin.stamp };
    const query = (cursor = initial) => ({ pair, stamp: pin.stamp, nonce: nonce(), ...cursor });

    async function send(input, path = route, headers = {}, method = 'POST') {
      const bytes = typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input);
      const req = request(node + path, { method, agent: false, signal: AbortSignal.timeout(4000),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes), ...headers } });
      const response = once(req, 'response');
      req.end(bytes);
      const [res] = await response;
      return receive(res);
    }

    async function page(cursor) {
      const input = query(cursor);
      const { status, value } = await send(input);
      assert.equal(status, 200);
      const body = verifyFeed(pin, input, value);
      assert.equal(body.until - body.at, 30000);
      assert.throws(() => verifyFeed(pin, query(cursor), value));
      return body;
    }

    async function stop() {
      child.kill('SIGTERM');
      assert.equal((await closed)[0], 0);
      assert.ok(output.length === 1 && errors === '');
    }
    return { pin, v7, query, send, page, stop };
  }
  return { start, file, pair, replies, journal: join(data, 'fresh-journal') };
}

async function receive(res) {
  assert.equal(res.headers['cache-control'], 'no-store');
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  assert.ok(bytes.length <= 65536 && res.complete && Number(res.headers['content-length']) === bytes.length);
  const value = JSON.parse(bytes);
  if (res.statusCode !== 200) {
    assert.deepEqual(Object.keys(value), ['error']);
    assert.equal(res.headers.connection, 'close');
  }
  return { status: res.statusCode, value };
}

test('v7-only store rejects v8, never upgrades on restart, and remains usable', async t => {
  const { start, pair, file } = await fixture(t);
  const old = await start('create', null);
  assert.equal((await old.send(old.query())).status, 400);
  const key = { owner: createOwner().owner, id: 'old', pair };
  assert.ok(await readWitness(old.v7, key) === null);
  await old.stop();
  await start('existing', file, true);
  const same = await start('existing', null);
  assert.ok(same.pin.stamp === old.pin.stamp);
  assert.ok(await readWitness(same.v7, key) === null);
  await same.stop();
});

test('real signed empty, delta and snapshot pages resume only with the bound key', async t => {
  const { start, pair, file, replies, journal } = await fixture(t);
  const w = await start();
  const empty = await w.page();
  assert.ok(!empty.more && !empty.reset && empty.tip === 0 && empty.items.length === 0);
  const author = createOwner();
  for (let n = 1; n <= 33; n++) {
    const head = toHead(signPost({ owner: author.owner, pair, action: 'withdraw',
      id: 'synthetic' + n, version: 1 }, author.privateKey));
    await observeWitness(w.v7, head);
    if (n === 33) await observeWitness(w.v7, head);
  }
  const delta = await w.page();
  assert.ok(delta.tip === 33 && delta.next === 32 && delta.more && delta.items.length === 32);
  assert.ok(delta.items.every((item, i) => item.seq === i + 1 && item.kind === 'withdrawn'));
  const last = await w.page({ ...initial, after: delta.next });
  assert.ok(last.next === 33 && !last.more && last.items.length === 1);
  const snapshot = await w.page({ ...initial, mode: 'snapshot' });
  assert.ok(snapshot.base === 33 && snapshot.next === 32 && snapshot.more);
  const tail = await w.page({ mode: 'snapshot', base: snapshot.base, after: snapshot.next });
  assert.ok(!tail.more && tail.next === 33 && tail.items[0].token === last.items[0].token);
  const ahead = await w.send(w.query({ ...initial, after: 34 }));
  assert.equal(ahead.status, 409);
  assert.equal(ahead.value.error, 'CONFLICT');
  assert.equal(replies.calls, 0);
  await w.stop();
  await start('existing', null, true);
  await start('existing', file + '-other', true);
  renameSync(file, journal);
  await start('existing', journal, true);
  renameSync(journal, file);
  const resumed = await start('existing');
  assert.ok(resumed.pin.stamp === w.pin.stamp);
  const end = await readFeed(resumed.pin, { ...initial, after: 33 });
  assert.ok(end.tip === 33 && !end.items.length && !end.reset);
  await resumed.stop();
});

test('v7 dual confirmation and terminal observation appear without raw data in v8', async t => {
  const { start, pair, replies } = await fixture(t);
  const w = await start();
  const { owner, privateKey } = createOwner();
  const key = { pair, owner, id: 'synthetic-post' };
  const body = { ...key, action: 'publish', version: 1, text: 'synthetic-text', keywords: [],
    expiresAt: Date.now() + 60000, contact: false, audience: 'public' };
  replies.head = toHead(signPost(body, privateKey));
  assert.ok((await refreshWitness(w.v7, key))?.signature === replies.head.signature);
  const confirmed = await w.page();
  const signed = JSON.stringify(confirmed);
  assert.ok(![key.owner, key.id, body.text, replies.head.signature].some(value => signed.includes(value)));
  const expected = feedItem(1, 'confirmed', replies.head);
  assert.ok(confirmed.items.length === 1 && JSON.stringify(confirmed.items[0]) === JSON.stringify(expected));
  await observeWitness(w.v7, toHead(signPost({ ...key, action: 'withdraw', version: 2 }, privateKey)));
  const update = await w.page({ ...initial, after: 1 });
  const [block] = update.items;
  assert.ok(block.token === expected.token && block.kind === 'withdrawn'
    && block.fingerprint === null && block.expiresAt === null);
  assert.ok(await readWitness(w.v7, key) === null);
  assert.equal(replies.calls, 2);
  await w.stop();
});

test('feed rejects foreign bindings, ambiguous JSON, invalid framing and v7 inputs', async t => {
  const { start, pair, replies } = await fixture(t);
  const w = await start();
  const input = w.query();
  const json = JSON.stringify(input);
  const v7 = { pair, stamp: w.pin.stamp, nonce: nonce(), owner: createOwner().owner, id: 'local' };
  const valid = await w.send(json.padEnd(4096));
  assert.equal(valid.status, 200);
  assert.equal(verifyFeed(w.pin, input, valid.value).tip, 0);
  async function bad(...args) {
    const { status, value } = await w.send(...args);
    assert.equal(status, 400);
    assert.equal(value.error, 'INVALID_INPUT');
  }
  for (const fields of [
    { stamp: nonce() }, { pair: randomBytes(32).toString('base64url') },
    { mode: 'other' }, { nonce: 'bad' }, { base: 1 }, { after: -1 },
    { mode: 'snapshot', after: 1, base: 1 }, { owner: v7.owner }, { key: w.pin.key },
  ]) await bad({ ...input, ...fields });
  for (const raw of [
    json.padEnd(4097), json.replace('{', '{"\\u0061fter":0,'),
    json.replace('"after":0', '"after":0e0'), json.replace('"base":0', '"base":-0'),
    Buffer.concat([Buffer.from(json), Buffer.of(255)]),
  ]) await bad(raw);
  for (const headers of [
    { 'Content-Type': 'text/plain' }, { 'Content-Encoding': 'gzip' },
    { Origin: w.pin.node }, { Cookie: 'synthetic' }, { Authorization: 'synthetic' },
    { Host: 'wrong.invalid' }, { Expect: '100-continue' },
  ]) await bad(input, route, headers);
  await bad(input, route + '?extra');
  await bad(input, route, {}, 'GET');
  await bad(v7);
  for (const action of ['observe', 'check', 'refresh']) await bad(input, '/v7/' + action);
  await assert.rejects(readFeed(w.pin, { ...initial, after: 1 }), { code: 'CONFLICT' });
  await assert.rejects(readFeed({ ...w.pin, key: createOwner().owner }, initial), { code: 'UNAVAILABLE' });
  assert.equal((await readFeed(w.pin, initial)).tip, 0);
  assert.equal(replies.calls, 0);
  await w.stop();
});

async function withdraw(w) {
  const { owner, privateKey } = createOwner();
  const key = { owner, pair: w.pin.pair, id: 'synthetic' };
  const head = toHead(signPost({ ...key, action: 'withdraw', version: 1 }, privateKey));
  assert.equal(await observeWitness(w.v7, head), true);
  // v7 exposes only confirmed, currently displayable heads.
  assert.ok(await readWitness(w.v7, key) === null);
}

test('feed rate ceiling preserves v7 observation and check', t => rateCeiling(t, false));
test('v8 and v9 share the feed rate ceiling independently of v7', t => rateCeiling(t, true));

async function rateCeiling(t, mixed) {
  const { start, file } = await fixture(t);
  const w = await start('create', file, false, mixed ? roots : []);
  for (let i = 0; i < 40; i++) {
    const { status } = await w.send('{}', mixed && i % 2 ? displayRoute : route);
    assert.equal(status, 400);
  }
  await assert.rejects(readFeed(w.pin, initial), { code: 'CAPACITY' });
  if (mixed) assert.equal((await w.send(w.query(), displayRoute)).status, 429);
  await withdraw(w);
  await w.stop();
}

test('eight incomplete feed requests leave v7 available and release on completion', t => inFlight(t, false));
test('eight mixed v8 and v9 requests share slots and preserve v7', t => inFlight(t, true));

async function inFlight(t, mixed) {
  const { start, file } = await fixture(t);
  const w = await start('create', file, false, mixed ? roots : []);
  const pending = [];
  try {
    for (let i = 0; i < 8; i++) {
      const body = JSON.stringify(w.query());
      const path = mixed && i % 2 ? displayRoute : route;
      const req = request(w.pin.node + path, { method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } });
      req.on('error', () => {});
      pending.push({ req, body });
      await new Promise((done, reject) => req.write(body.slice(0, 1), error => error ? reject(error) : done()));
    }
    await withdraw(w);
    await assert.rejects(readFeed(w.pin, initial), { code: 'CAPACITY' });
    if (mixed) assert.equal((await w.send(w.query(), displayRoute)).status, 429);
    await Promise.all(pending.map(async ({ req, body }) => {
      const response = once(req, 'response');
      req.end(body.slice(1));
      const [res] = await response;
      assert.equal((await receive(res)).status, 200);
    }));
    const next = await readFeed(w.pin, initial);
    assert.equal(next.tip, 1);
    assert.equal(next.items[0].kind, 'withdrawn');
  } finally {
    for (const { req } of pending) req.destroy();
    await w.stop();
  }
}

async function displayPage(w, cursor = initial) {
  const input = w.query(cursor);
  const { status, value } = await w.send(input, displayRoute);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(value).sort(), ['page', 'seal']);
  const page = verifyFeed(w.pin, input, value.page);
  if (page.mode !== 'delta' || page.reset || page.more) {
    assert.ok(value.seal === null);
    return { page, root: null };
  }
  const seal = verifyDisplay(w.pin, value.seal, Date.now());
  assert.ok(seal.tip === page.tip && seal.at === page.at && seal.until === page.until);
  assert.throws(() => verifyDisplay(w.pin, value.seal, seal.until));
  return { page, root: seal.root };
}

test('v9 requires explicit flags and can be enabled and disabled on a v8 store', async t => {
  const { start, file, pair, replies } = await fixture(t);
  await start('create', null, true, roots);
  await start('create', file, true, ['--display-roots']);
  await start('create', file, true, ['--display-roots', 'off']);
  await start('create', file, true, [...roots, ...roots]);
  const old = await start();
  assert.equal((await old.send(old.query(), displayRoute)).status, 400);
  const { owner, privateKey } = createOwner();
  const key = { owner, pair, id: 'display' };
  const body = { ...key, action: 'publish', text: 'synthetic', keywords: [],
    expiresAt: Date.now() + 60000, contact: false, audience: 'public' };
  async function confirm(w, version) {
    const record = signPost({ ...body, version }, privateKey);
    replies.head = toHead(record);
    assert.ok((await refreshWitness(w.v7, key))?.signature === replies.head.signature);
    return record;
  }
  const original = await confirm(old, 1);
  await old.stop();

  const tree = createDisplayTree();
  const empty = tree.root();
  const w = await start('existing', file, false, roots);
  assert.ok(w.pin.stamp === old.pin.stamp);
  const first = await displayPage(w);
  tree.set(feedItem(1, 'confirmed', replies.head));
  assert.ok(first.page.tip === 1 && first.root === tree.root() && first.root !== empty);
  const revised = await confirm(w, 2);
  const update = await displayPage(w, { ...initial, after: 1 });
  tree.set(feedItem(2, 'confirmed', replies.head));
  assert.ok(update.page.tip === 2 && update.root === tree.root() && update.root !== first.root);
  const { seal } = await readDisplayFeed(w.pin, { ...initial, after: 2 });
  const proof = { seal, seq: 2, siblings: tree.path(2) };
  assert.equal(verifyProof(w.pin, revised, proof).tip, 2);
  assert.throws(() => verifyProof(w.pin, original, proof));
  assert.equal(replies.calls, 4);
  assert.equal((await w.page()).tip, 2);
  await w.stop();

  const resumed = await start('existing', file, false, roots);
  assert.ok(resumed.pin.stamp === old.pin.stamp);
  const same = await displayPage(resumed, { ...initial, after: 2 });
  assert.ok(same.page.tip === 2 && !same.page.items.length && same.root === update.root);
  await observeWitness(resumed.v7, toHead(signPost({ ...key, action: 'withdraw', version: 3 }, privateKey)));
  const removed = await displayPage(resumed, { ...initial, after: 2 });
  assert.ok(removed.page.items[0].kind === 'withdrawn' && removed.root === empty);
  await resumed.stop();
  const plain = await start('existing');
  assert.ok(plain.pin.stamp === old.pin.stamp);
  assert.equal((await plain.send(plain.query(), displayRoute)).status, 400);
  assert.equal((await plain.page()).tip, 3);
  await plain.stop();
});

test('v9 seals empty and final deltas only, never incomplete deltas or snapshots', async t => {
  const { start, file, pair } = await fixture(t);
  const w = await start('create', file, false, roots);
  const empty = await displayPage(w);
  assert.ok(empty.page.tip === 0 && !empty.page.items.length);
  const { owner, privateKey } = createOwner();
  for (let n = 1; n <= 33; n++) {
    const body = { owner, pair, action: 'withdraw', id: 'display' + n, version: 1 };
    await observeWitness(w.v7, toHead(signPost(body, privateKey)));
  }
  const first = await displayPage(w);
  assert.ok(first.page.more && first.page.next === 32);
  const full = await readDisplayFeed(w.pin, initial);
  assert.ok(full.page.items.length === 32 && full.seal === null);
  const last = await displayPage(w, { ...initial, after: first.page.next });
  assert.ok(last.page.next === 33 && last.root === empty.root);
  const { page } = await displayPage(w, { ...initial, mode: 'snapshot' });
  assert.ok(page.more && page.base === 33);
  const tail = await displayPage(w, { mode: 'snapshot', after: page.next, base: page.base });
  assert.ok(!tail.page.more && tail.page.next === 33);
  await w.stop();
});
