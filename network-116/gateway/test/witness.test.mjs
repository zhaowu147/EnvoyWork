import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { readGuarded } from '../../transport/witness.mjs';
import { local } from './local.mjs';

const token = () => randomBytes(16).toString('base64url');
const origin = 'http://localhost:7411';
const peer = 'http://localhost:7412';
const pair = pairId(origin, peer);
const path = '/v7/head';
const pin = Object.freeze({ node: 'http://localhost:7413', stamp: token() });
const { owner, privateKey } = createOwner();
const key = { owner, id: 'sample', pair };
const request = () => ({ ...key, witness: pin.node, stamp: pin.stamp, nonce: token() });
const publish = (fields = {}) => signPost({
  ...key, action: 'publish', version: 1, audience: 'public', contact: false,
  text: 'synthetic', keywords: [], expiresAt: null, ...fields,
}, privateKey);
const protectedSite = (t, read) => local(t, {
  witness: pin, changes() {}, read,
}, { origin, peer, batchRead: true });

test('guarded wire returns only a challenge-bound signed head or null for each local state', async t => {
  let current;
  const client = await protectedSite(t, () => current);
  const withdrawn = signPost({ ...key, action: 'withdraw', version: 2 }, privateKey);
  for (const status of ['active', 'withdrawn', 'conflict', 'expired', 'missing']) {
    const record = { active: publish(), withdrawn }[status] ?? null;
    current = { status, record };
    const head = record && toHead(record);
    const input = request();
    const reply = await client.post(path, input);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['cache-control'], 'no-store');
    assert.ok(isDeepStrictEqual(reply.json(), { nonce: input.nonce, stamp: pin.stamp, head }));
    assert.ok(isDeepStrictEqual(await readGuarded(client.node, pin, key), head));
  }
});

test('unbound sites expose no head endpoint, malformed and mismatched challenges never read', async t => {
  for (const config of [{ origin }, { origin, peer }]) {
    const client = await local(t, { changes() {} }, config);
    assert.equal((await client.post(path, request())).status, 404);
  }
  let reads = 0;
  const client = await protectedSite(t, () => { reads++; });
  for (const change of [
    { nonce: 'bad' }, { stamp: token() }, { witness: peer }, { pair: pairId(peer, pin.node) },
    { id: '' }, { owner: 'bad' }, { extra: true },
  ]) {
    const reply = await client.post(path, { ...request(), ...change });
    assert.equal(reply.status, 400);
    assert.ok(isDeepStrictEqual(reply.json(), { error: 'INVALID_INPUT' }));
  }
  assert.equal((await client.post(path, { ...request(), id: 'x'.repeat(4096) })).status, 413);
  assert.equal(reads, 0);
});

test('wrong key, group, signature and storage faults fail closed without details', async t => {
  let record;
  const client = await protectedSite(t, () => {
    if (!record) throw new Error('synthetic private detail');
    return { status: 'active', record };
  });
  for (record of [
    publish({ id: 'other' }), publish({ pair: pairId(peer, pin.node) }),
    { ...publish(), signature: publish({ version: 2 }).signature }, null,
  ]) {
    const reply = await client.post(path, request());
    assert.equal(reply.status, 503);
    assert.ok(isDeepStrictEqual(reply.json(), { error: 'UNAVAILABLE' }));
  }
});

test('head and ordinary reads consume the same 240-key budget', async t => {
  t.mock.method(performance, 'now', () => 1);
  let reads = 0;
  const client = await protectedSite(t, () => {
    reads++;
    return { status: 'missing', record: null };
  });
  const keys = Array.from({ length: 5 }, (_, i) => ({ owner, id: String(i) }));
  for (let i = 0; i < 47; i++) assert.equal((await client.post('/v1/read', { keys })).status, 200);
  assert.equal((await client.call('readBatch', { keys: keys.slice(1) })).isError, false);
  assert.equal((await client.post(path, request())).status, 200);
  assert.equal((await client.post('/v1/read', keys[0])).status, 429);
  assert.equal((await client.post(path, request())).status, 429);
  assert.equal(reads, 240);
});
