import assert from 'node:assert/strict';
import { createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { signCard, verifyCard, verifyMeshItem } from '../mesh.mjs';

const invalid = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const same = (a, b) => assert.ok(isDeepStrictEqual(a, b));
const local = createOwner();
const other = createOwner();
const author = createOwner();
const node = 'http://127.0.0.2:14401';
const peer = 'http://[::1]:14402';
const third = 'https://third.example';
const pair = pairId(node, peer);
const now = 1800000000000;
const epoch = randomBytes(16).toString('base64url');
const bare = {
  v: 1, node, key: local.owner, at: now, until: now + 300000, peer: null, mailKey: null, epoch, neighbors: [],
};
const full = { ...bare, peer, mailKey: other.owner, neighbors: [third, peer] };
const getter = { enumerable: true, get() { assert.fail('getter executed'); } };
const signLocal = body => signCard(body, local.privateKey);
const base = {
  action: 'publish', id: 'p', version: 1, pair, audience: 'public', contact: false,
  expiresAt: null, text: 'T', keywords: ['K'],
};
function post(changes = {}, writer = author) {
  return signPost({ ...base, owner: writer.owner, ...changes }, writer.privateKey);
}
function withdraw(group = pair) {
  return signPost({ owner: author.owner, action: 'withdraw', id: 'p', version: 2, pair: group }, author.privateKey);
}

test('card has a separate Ed25519 domain, canonical fields and independent copies', () => {
  const original = structuredClone(full);
  const signed = signLocal(original);
  original.neighbors.reverse();
  const checked = verifyCard(signed, node, now);
  same(checked, full);
  checked.neighbors.pop();
  same(verifyCard(signed, node, now), full);
  const keys = ['at', 'epoch', 'key', 'mailKey', 'neighbors', 'node', 'peer', 'until', 'v'];
  const json = JSON.stringify(full, keys);
  assert.ok(JSON.stringify(signed.body) === json);
  const message = Buffer.from('envoywork.discovery.116.mesh.card\n' + json);
  assert.ok(verify(null, message, createPublicKey(local.privateKey), Buffer.from(signed.signature, 'base64url')));
  same(verifyCard({ ...signed, body: full }, node, now), full);
  const old = sign(null, Buffer.from('envoywork.discovery.116.pair\n' + json), local.privateKey);
  assert.throws(() => verifyCard({ ...signed, signature: old.toString('base64url') }, node, now), invalid);
  assert.throws(() => signCard(full, other.privateKey), invalid);
  assert.throws(() => signCard(full, 'not-a-key'), invalid);
  same(verifyCard(signLocal(bare), node, now), bare);
});

test('card time, exact source, future skew and all signed fields are binding', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const signed = signLocal(full);
  same(verifyCard(signed, node), full);
  same(verifyCard(signed, node, now - 30000), full);
  same(verifyCard(signed, node, full.until - 1), full);
  for (const clock of [now - 30001, full.until, NaN, null, -1, now + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => verifyCard(signed, node, clock), invalid);
  }
  for (const expected of [peer, node + '/', undefined, {}]) {
    assert.throws(() => verifyCard(signed, expected), invalid);
  }
  for (const change of [
    { node: 'https://different.example' }, { at: now + 1 }, { until: full.until - 1 },
    { peer: null }, { mailKey: null }, { key: author.owner }, { neighbors: full.neighbors.toReversed() },
    { epoch: randomBytes(16).toString('base64url') },
  ]) {
    const body = { ...full, ...change };
    assert.throws(() => verifyCard({ ...signed, body }, body.node, now), invalid);
  }
  assert.throws(() => verifyCard({ ...signed, extra: 0 }, node, now), invalid);
  assert.throws(() => verifyCard({ ...signed, signature: signed.signature + '=' }, node, now), invalid);
});

test('rejects invalid, aliased or repeated origins, noncanonical epoch and non-JSON data', () => {
  const neighbors = Array.from({ length: 8 }, (_, i) => 'http://127.0.0.1:' + (14500 + i));
  const max = { ...full, neighbors, until: now + 1 };
  same(verifyCard(signLocal(max), node, now), max);
  const bad = [node + '/', 'http://127.1:80', 'http://third.example', 'https://third.example:443',
    third + '?q', third + '#', 'https://n@third.example', 'https://THIRD.example', 'http://localhost:0'];
  for (const value of bad) {
    for (const change of [{ node: value }, { peer: value }, { neighbors: [value] }]) {
      assert.throws(() => signLocal({ ...full, ...change }), invalid);
    }
  }
  for (const change of [
    { v: 2 }, { key: epoch }, { mailKey: local.owner }, { mailKey: false }, { peer: node },
    { epoch: epoch + '=' }, { epoch: epoch.slice(0, -1) + 'B' }, { epoch: [] },
    { at: 0 }, { at: now - 0.5 }, { until: now }, { until: now - 1 }, { until: full.until + 1 },
    { until: Number.MAX_SAFE_INTEGER + 1 }, { extra: false }, { neighbors: null },
    { neighbors: [peer, peer] }, { neighbors: [node] }, { neighbors: [...neighbors, third] },
    { neighbors: new Array(1) }, { neighbors: new Proxy([], {}) },
    { neighbors: Object.defineProperty([peer], '0', getter) },
    { neighbors: Object.assign([peer], { extra: 0 }) },
  ]) assert.throws(() => signLocal({ ...full, ...change }), invalid);
  for (const key of Object.keys(full)) {
    const partial = { ...full };
    delete partial[key];
    assert.throws(() => signLocal(partial), invalid);
    assert.throws(() => signLocal(Object.defineProperty({ ...full }, key, getter)), invalid);
  }
});

test('pair records may come from different pairs but never change lane or expose expired text', () => {
  for (const group of [pair, pairId(peer, third)]) {
    const publish = { record: post({ pair: group, expiresAt: now + 1 }) };
    const removal = { record: withdraw(group) };
    const expired = { expired: toHead(publish.record) };
    const copy = verifyMeshItem(publish, 'state', now);
    same(copy, publish);
    copy.record.body.keywords.pop();
    assert.equal(publish.record.body.keywords.length, 1);
    same(verifyMeshItem(removal, 'withdraw', now), removal);
    same(verifyMeshItem(expired, 'state', now + 1), expired);
    assert.throws(() => verifyMeshItem(publish, 'state', now + 1), invalid);
    assert.throws(() => verifyMeshItem(expired, 'state', now), invalid);
    assert.throws(() => verifyMeshItem(expired, 'withdraw', now + 1), invalid);
    assert.throws(() => verifyMeshItem(removal, 'state', now), invalid);
    assert.throws(() => verifyMeshItem(publish, 'withdraw', now), invalid);
  }
  const permanent = { record: post() };
  same(verifyMeshItem(permanent, 'state'), permanent);
  assert.throws(() => verifyMeshItem({ expired: toHead(permanent.record) }, 'state', now), invalid);
  assert.throws(() => verifyMeshItem({ expired: toHead(withdraw()) }, 'state', now), invalid);
});

test('conflicts require two separately verified divergent heads of exactly the same revision', () => {
  const first = toHead(post({ expiresAt: now }));
  const second = toHead(post({ text: 'U', expiresAt: now - 1 }));
  for (const list of [[first, second], [second, first], [first, toHead(post())]]) {
    const item = { conflict: list };
    const checked = verifyMeshItem(item, 'state', now);
    same(checked, item);
    assert.notEqual(checked.conflict[0], item.conflict[0]);
    assert.throws(() => verifyMeshItem(item, 'withdraw', now), invalid);
  }
  for (const head of [
    first, toHead(post({ pair: pairId(peer, third) })), toHead(post({ id: 'q' })),
    toHead(post({}, other)), toHead(post({ version: 2 })), toHead(withdraw()),
    { ...second, signature: first.signature }, { ...second, text: 'T' },
  ]) assert.throws(() => verifyMeshItem({ conflict: [first, head] }, 'state', now), invalid);
  for (const conflict of [
    [], [first], new Array(2), [first, first, second], new Proxy([first, second], {}),
    Object.defineProperty([first, second], '0', getter), Object.assign([first, second], { extra: true }),
  ]) assert.throws(() => verifyMeshItem({ conflict }, 'state', now), invalid);
});

test('single-site records, malformed wrappers and unsigned changes never become mesh items', () => {
  const { pair: _group, ...body } = post().body;
  const publish = signPost(body, author.privateKey);
  const removal = signPost({ action: 'withdraw', id: 'p', owner: author.owner, version: 2 }, author.privateKey);
  assert.throws(() => verifyMeshItem({ record: publish }, 'state', now), invalid);
  assert.throws(() => verifyMeshItem({ record: removal }, 'withdraw', now), invalid);
  const record = post();
  for (const lane of [null, true, 'unknown', undefined]) {
    assert.throws(() => verifyMeshItem({ record }, lane, now), invalid);
  }
  for (const item of [
    {}, null, false, { record, expired: toHead(record) }, { record, extra: true }, { record: signLocal(full) },
    { record: { ...record, body: { ...record.body, text: 'U' } } }, { packet: {} },
    Object.defineProperty({}, 'record', getter), new Proxy({ record }, {}),
    { record: Object.defineProperty({ ...record }, 'signature', getter) },
  ]) assert.throws(() => verifyMeshItem(item, 'state', now), invalid);
  assert.throws(() => verifyMeshItem({ record }, 'state', NaN), invalid);
});
