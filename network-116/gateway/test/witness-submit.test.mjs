import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { parseWitnessRequest } from '../../core/witness.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { readGuarded } from '../../transport/witness.mjs';
import { jsonHeaders, local, received } from './local.mjs';

const site = { origin: 'http://localhost:7411', peer: 'http://localhost:7412' };
const pair = pairId(site.origin, site.peer);
const { owner, privateKey } = createOwner();
const key = { owner, id: 'synthetic' };
const record = signPost({
  ...key, pair, version: 1, action: 'publish', text: 'synthetic', audience: 'public',
  contact: false, keywords: [], expiresAt: null,
}, privateKey);
const withdrawal = signPost({ ...key, pair, version: 2, action: 'withdraw' }, privateKey);

test('both transports wait for the protected directory, rejection neither commits nor wakes', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let allow = false;
  let calls = 0;
  const witness = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { nonce, stamp, head } = parseWitnessRequest(req.url, JSON.parse(Buffer.concat(chunks)));
    calls++;
    started.resolve();
    await gate.promise;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    assert.ok(isDeepStrictEqual(head, toHead(head.action === 'withdraw' ? withdrawal : record)));
    res.end(JSON.stringify({ nonce, stamp, ok: allow }));
  });
  witness.listen(0, '127.0.0.1');
  await once(witness, 'listening');
  t.after(() => {
    gate.resolve();
    witness.closeAllConnections();
    witness.close();
  });
  const pin = { node: 'http://127.0.0.1:' + witness.address().port, stamp: randomBytes(16).toString('base64url') };
  const db = openDirectory({ path: ':memory:', pair, witness: pin });
  t.after(() => db.close());
  const api = await local(t, db, site);
  const cursor = { lane: 'withdraw', after: 0, limit: 1 };
  const { epoch } = db.changes(cursor);
  const waiting = received(api.server);
  const changes = api.post('/v3/changes', { ...cursor, wait: { epoch, state: 0 } });
  const pending = await waiting;
  const sent = received(api.server);
  const response = api.post('/v1/submit', record);
  const submission = await sent;
  await started.promise;
  assert.equal(submission.writableEnded, false);
  assert.equal(db.read(key).status, 'missing');
  gate.resolve();
  assert.equal((await response).status, 503);
  assert.equal(db.read(key).status, 'missing');
  assert.equal(pending.writableEnded, false);

  allow = true;
  const stored = await api.call('submit', record);
  assert.equal(stored.structuredContent.status, 'stored');
  assert.equal(stored.structuredContent.scope, 'local');
  assert.equal((await changes).status, 200);
  assert.ok(isDeepStrictEqual(await readGuarded(api.node, pin, { ...key, pair }), toHead(record)));
  allow = false;
  const denied = await api.call('submit', withdrawal);
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.structuredContent, { error: 'UNAVAILABLE' });
  assert.equal(db.read(key).status, 'active');
  allow = true;
  assert.equal((await api.post('/v1/submit', withdrawal)).json().status, 'withdrawn');
  assert.ok(isDeepStrictEqual(await readGuarded(api.node, pin, { ...key, pair }), toHead(withdrawal)));
  assert.equal(calls, 4);
});

test('late conflicts wake waiting peers and capacity failures stay anonymous', { timeout: 2000 }, async t => {
  const epoch = 'A'.repeat(22);
  let code = 'CONFLICT';
  const api = await local(t, {
    changes: ({ lane }) => ({ lane, epoch, next: 0, items: [], more: false }),
    async submit() {
      await setImmediate();
      throw Object.assign(new Error('synthetic private failure'), { code });
    },
  }, site);
  const waiting = received(api.server);
  const changes = api.post('/v3/changes', {
    lane: 'withdraw', after: 0, limit: 1, wait: { epoch, state: 0 },
  });
  await waiting;
  const conflict = await api.post('/v1/submit', record);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json(), { error: 'CONFLICT' });
  assert.equal((await changes).status, 200);
  code = 'CAPACITY';
  const denied = await api.call('submit', record);
  assert.ok(denied.isError);
  assert.deepEqual(denied.structuredContent, { error: 'CAPACITY' });
});

test('close callback drains a protected write even after the caller disconnects', async t => {
  const gate = Promise.withResolvers();
  const pin = Object.freeze({ node: 'http://localhost:7413', stamp: 'A'.repeat(22) });
  const { server, port } = await local(t, {
    witness: pin, changes() {}, submit: () => gate.promise,
  }, site);
  const sent = received(server);
  const req = request({ host: '127.0.0.1', port, path: '/v1/submit', method: 'POST', headers: jsonHeaders });
  req.on('error', () => {});
  req.end(JSON.stringify(record));
  const res = await sent;
  const closed = once(res, 'close');
  req.destroy();
  await closed;
  let drained = false;
  const done = new Promise(resolve => server.close(() => { drained = true; resolve(); }));
  await setImmediate();
  assert.equal(drained, false);
  gate.resolve({ ...key, status: 'stored', version: 1 });
  await done;
  assert.equal(drained, true);
});
