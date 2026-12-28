import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createDisplayTree, signDisplay, verifyDisplay, verifyProof } from '../display.mjs';
import { feedItem } from '../feed.mjs';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';

const bad = { code: 'INVALID_RECORD', message: 'INVALID_RECORD' };
const now = 1800000000000;
const max = Number.MAX_SAFE_INTEGER;
const author = createOwner();
const operator = createOwner();
const other = createOwner();
const random = () => randomBytes(16).toString('base64url');
const pin = {
  key: operator.owner, node: 'https://w.invalid', stamp: random(),
  pair: pairId('https://a.invalid', 'https://b.invalid'),
};
function post(changes = {}) {
  return signPost({
    owner: author.owner, action: 'publish', id: 'item', version: 1, pair: pin.pair,
    audience: 'public', expiresAt: null, contact: false, text: 'sample', keywords: [], ...changes,
  }, author.privateKey);
}
const record = post();
const item = (seq, source = record) => feedItem(seq, 'confirmed', toHead(source));
const digest = text => createHash('sha256').update(text).digest('base64url');
function row(seq, id = seq, kind = 'confirmed') {
  return {
    seq, token: digest('token' + id), kind, expiresAt: null,
    fingerprint: kind === 'confirmed' ? digest('fingerprint' + seq) : null,
  };
}
function issue(tree, seq, tip = seq, at = now) {
  const seal = signDisplay(pin, operator.privateKey, { tip, root: tree.root(), at });
  return { seal, seq, siblings: tree.path(seq) };
}

// Independent implementation uses BigInt and rebuilds a complete sparse
// reference from scratch. It shares no indexing or hashing helpers with G7.
const domain = 'envoywork.discovery.116.display';
const canonical = value => JSON.stringify(value, Object.keys(value).sort());
const combine = (left, right) => digest(domain + '.node\n' + left + right);
function reference(rows, seq) {
  let empty = digest(domain + '.empty\n');
  let nodes = new Map();
  for (const data of rows) {
    nodes.set(BigInt(data.seq), digest(domain + '.leaf\n' + canonical(data)));
  }
  let index = BigInt(seq);
  const siblings = [];
  for (let h = 0; h < 53; h++) {
    siblings.push(nodes.get(index ^ 1n) ?? null);
    const parents = new Map();
    for (const position of nodes.keys()) {
      const left = position & ~1n;
      parents.set(left >> 1n, combine(nodes.get(left) ?? empty, nodes.get(left + 1n) ?? empty));
    }
    index >>= 1n;
    nodes = parents;
    empty = combine(empty, empty);
  }
  return { root: nodes.get(0n) ?? empty, siblings };
}

test('published empty and single-leaf vectors use canonical G6 fields and 53 levels', () => {
  const tree = createDisplayTree();
  assert.ok(tree.root() === '0IGyXtcWi37RpGJooREyYh0uYmVPXuIHImfwUTh9YWc');
  const one = {
    seq: 1, token: digest('test-token'), kind: 'confirmed',
    fingerprint: digest('test-fingerprint'), expiresAt: null,
  };
  assert.ok(digest(domain + '.leaf\n' + canonical(one)) === 'cdJRhHbAN6KXTLf4gVTW6KWQZ7HvjuR7NrGWWP7J2k0');
  tree.load([one]);
  assert.ok(tree.root() === 'RVGlFw0KXJvG2p2JLYAG6KaDim-AZNtGhpjRMnzQJIg');
  assert.ok(same(tree.path(1), Array(53).fill(null)));
  tree.path(1)[0] = 'changed';
  assert.ok(tree.path(1)[0] === null);
  tree.set(one);
  one.seq = 2;
  assert.ok(tree.path(2) === null);
  assert.throws(() => tree.load([]), bad);
});

test('all 53 siblings, including high positions, agree with independent arithmetic and fit the wire bound', () => {
  const rows = [item(max)];
  for (let h = 0n; h < 53n; h++) rows.push(row(Number(BigInt(max) ^ (1n << h))));
  const tree = createDisplayTree();
  tree.load(rows.toReversed().values());
  const proof = issue(tree, max);
  const expected = reference(rows, max);
  assert.ok(expected.root === tree.root() && same(expected.siblings, proof.siblings));
  assert.ok(proof.siblings.every(sibling => sibling !== null));
  assert.ok(Buffer.byteLength(JSON.stringify(proof)) < 6144);
  assert.equal(verifyProof(pin, record, proof, now).tip, max);
  for (let h = 0; h < 53; h++) {
    const broken = { ...proof, siblings: proof.siblings.with(h, null) };
    assert.throws(() => verifyProof(pin, record, broken, now), bad);
  }
});

test('updates, adjacent moves and removals agree with bulk loading the same current view', () => {
  const tree = createDisplayTree();
  const active = new Map();
  const mutations = [
    row(2), row(3, 2), row(4), row(5), row(6, 2), row(7, 4, 'pending'),
    row(8, 2, 'expired'), row(9, 4), row(10, 5, 'conflict'), row(11, 2),
    row(2 ** 32 + 3, 4), row(2 ** 52 + 3, 2), row(max - 1, 2),
    row(max, 4, 'withdrawn'),
  ];
  for (const entry of mutations) {
    const old = active.get(entry.token);
    tree.set(entry);
    if (old) assert.ok(tree.path(old.seq) === null);
    if (entry.kind === 'confirmed') active.set(entry.token, entry);
    else active.delete(entry.token);
    const rebuilt = createDisplayTree();
    rebuilt.load(active.values());
    const sample = active.values().next().value;
    const expected = reference(active.values(), sample.seq);
    assert.ok(tree.root() === expected.root && rebuilt.root() === expected.root);
    assert.ok(same(tree.path(sample.seq), expected.siblings));
  }
  for (const kind of ['pending', 'expired', 'conflict', 'withdrawn']) {
    const fresh = createDisplayTree();
    fresh.load([row(1), row(2, 2, kind)]);
    fresh.set(row(3, 1, kind));
    assert.ok(fresh.root() === createDisplayTree().root());
  }
});

test('failed load or update cannot publish partial changes, use duplicate positions or invoke accessors', () => {
  const tree = createDisplayTree();
  const original = tree.root();
  function* broken() {
    yield row(1);
    tree.set(row(2));
  }
  for (const rows of [null, {}, broken(), [row(1), row(1, 3)], [row(1), row(2, 1)],
    [row(1, 2, 'expired'), row(1)], [row(2), row(1, 2, 'pending')]]) {
    assert.throws(() => tree.load(rows), bad);
    assert.ok(tree.root() === original && tree.path(1) === null);
  }
  tree.load([row(10), row(20)]);
  const populated = tree.root();
  let reads = 0;
  const get = () => { reads++; return 1; };
  for (const entry of [
    row(9, 10), row(20, 10), row(10, 10, 'withdrawn'), row(10, 30, 'pending'),
    { ...row(10), fingerprint: digest('other') }, { ...row(11), kind: 'invalid' },
    { ...row(11), expiresAt: -1 }, { ...row(11), token: 'invalid' },
    { ...row(11), fingerprint: null }, { ...row(11), kind: 'conflict' }, { ...row(11), unused: true },
    Object.defineProperty(row(11), 'seq', { enumerable: true, get }), new Proxy(row(11), { get }),
  ]) {
    assert.throws(() => tree.set(entry), bad);
    assert.ok(tree.root() === populated);
  }
  for (const seq of [0, -1, 0.5, max + 1, '1', null, NaN]) {
    assert.throws(() => tree.path(seq), bad);
    assert.throws(() => tree.set({ ...row(11), seq }), bad);
  }
  assert.equal(reads, 0);
});

test('independent seal bytes bind the pin, tip and exact validity interval to the v9 domain', () => {
  const view = { at: now, root: createDisplayTree().root(), tip: 0 };
  const seal = signDisplay(pin, operator.privateKey, view);
  const bytes = (body, label = domain) => Buffer.from(label + '\n' + canonical(body));
  function signed(body, label) {
    return { body, signature: sign(null, bytes(body, label), operator.privateKey).toString('base64url') };
  }
  assert.ok(verify(null, bytes(seal.body), createPublicKey(operator.privateKey),
    Buffer.from(seal.signature, 'base64url')));
  const reversed = Object.fromEntries(Object.entries(seal.body).reverse());
  assert.ok(same(verifyDisplay(pin, signed(reversed), now), seal.body));
  for (const time of [now - 2000, now + 29999]) assert.equal(verifyDisplay(pin, seal, time).tip, 0);
  for (const time of [now - 2001, now + 30000, NaN, 0, 1.1]) {
    assert.throws(() => verifyDisplay(pin, seal, time), bad);
  }
  for (const change of [{ v: 8 }, { node: 'https://other.invalid' }, { stamp: random() },
    { pair: digest('group') }, { key: other.owner }, { until: now + 30001 }, { extra: 1 },
    { root: digest('wrong empty root') }, { tip: -0 }, { tip: -1 }, { tip: 1.5 }]) {
    assert.throws(() => verifyDisplay(pin, signed({ ...seal.body, ...change }), now), bad);
  }
  for (const change of [{ stamp: random() }, { pair: digest('B') }, { key: other.owner },
    { node: pin.node + '/' }, { node: 'http://external.invalid' }, { extra: true }]) {
    assert.throws(() => verifyDisplay({ ...pin, ...change }, seal, now), bad);
  }
  assert.throws(() => verifyDisplay(pin, signed(seal.body, 'envoywork.discovery.116.feed'), now), bad);
  assert.throws(() => verifyDisplay(pin, { ...seal, signature: seal.signature + '=' }, now), bad);
  assert.throws(() => signDisplay(pin, other.privateKey, view), bad);
  for (const change of [{ at: max - 29999 }, { at: 0 }, { extra: 0 }, { root: 'bad' }, { tip: -0 }]) {
    assert.throws(() => signDisplay(pin, operator.privateKey, { ...view, ...change }), bad);
  }
});

test('proof validates the original signed publication independently of the matching feed row', () => {
  const source = post({ expiresAt: now + 500 });
  const tree = createDisplayTree();
  tree.set(item(1, source));
  const proof = issue(tree, 1);
  const current = verifyProof(pin, source, proof, now + 499);
  assert.equal(current.until, now + 30000);
  current.tip = 0;
  assert.equal(proof.seal.body.tip, 1);
  assert.throws(() => verifyProof(pin, source, proof, now + 500), bad);
  // Even within clock tolerance the original lease cannot end before
  // the signed view begins. Such a row may still contribute to the root.
  const late = issue(tree, 1, 1, now + 500);
  assert.equal(verifyDisplay(pin, late.seal, now).tip, 1);
  assert.throws(() => verifyProof(pin, source, late, now), bad);
  const withdrawal = signPost({
    action: 'withdraw', owner: author.owner, id: 'item', pair: pin.pair, version: 2,
  }, author.privateKey);
  const { pair: ignored, ...standalone } = source.body;
  for (const candidate of [record, post({ version: 2 }), post({ id: 'other' }), withdrawal,
    signPost(standalone, author.privateKey), post({ pair: digest('foreign') }),
    { ...source, body: { ...source.body, text: 'altered' } }, { ...source, signature: record.signature }]) {
    assert.throws(() => verifyProof(pin, candidate, proof, now), bad);
  }
  const root = tree.root();
  tree.set(feedItem(2, 'withdrawn', toHead(withdrawal)));
  assert.ok(tree.root() !== root && tree.path(1) === null);
  // An earlier seal is time-limited evidence of the old view only.
  assert.equal(verifyProof(pin, source, proof, now).tip, 1);
  const stale = issue(tree, 1, 2);
  assert.throws(() => verifyProof(pin, source, { ...proof, seal: stale.seal }, now), bad);
});

test('noncanonical, absent and impossible paths fail even if a root was signed', () => {
  const tree = createDisplayTree();
  tree.set(item(3));
  const proof = issue(tree, 3);
  const wrongTip = issue(tree, 3, 2);
  const empty = digest(domain + '.empty\n');
  let reads = 0;
  const trap = { enumerable: true, get() { reads++; return null; } };
  for (const siblings of [null, {}, Array(53), Array(52).fill(null), Array(54).fill(null),
    proof.siblings.with(0, empty), proof.siblings.with(1, ''), proof.siblings.with(1, digest('fake')),
    Object.assign([...proof.siblings], { extra: 1 }),
    Object.defineProperty([...proof.siblings], 2, trap), new Proxy(proof.siblings, { get: trap.get })]) {
    assert.throws(() => verifyProof(pin, record, { ...proof, siblings }, now), bad);
  }
  assert.equal(reads, 0);
  for (const value of [false, null, wrongTip, { ...proof, extra: 1 }, { ...proof, seq: 0 },
    { ...proof, seq: 1 }, { ...proof, seq: max + 1 }, { ...proof, seq: '3' }]) {
    assert.throws(() => verifyProof(pin, record, value, now), bad);
  }
  tree.set(row(4));
  const hidden = issue(tree, 3, 3);
  assert.throws(() => verifyProof(pin, record, hidden, now), bad);
});
