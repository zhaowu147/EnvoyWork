import assert from 'node:assert/strict';
import { hash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { createDisplayTree, signDisplay, verifyProof } from '../display.mjs';
import { feedItem } from '../feed.mjs';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';

const full = { code: 'CAPACITY', message: 'CAPACITY' };
const bad = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const empty = createDisplayTree().root();
const limited = maxNodes => createDisplayTree({ maxNodes });
const digest = value => hash('sha256', String(value), 'base64url');

function row(seq, id = seq, kind = 'confirmed') {
  return {
    seq, kind, token: digest(id), expiresAt: null,
    fingerprint: kind === 'confirmed' ? digest('view-' + seq) : null,
  };
}

test('a tree owns its exact positive node budget, with no ambient or mutable override', () => {
  let reads = 0;
  const option = { maxNodes: 54 };
  const get = () => { reads++; return 54; };
  const hidden = Object.defineProperty({}, 'maxNodes', { enumerable: true, get });
  for (const invalid of [
    null, {}, 54, [], { ...option, extra: true }, Object.create(option), hidden,
    new Proxy(option, { get, ownKeys: get }), { [Symbol()]: true, ...option },
  ]) assert.throws(() => createDisplayTree(invalid), bad);
  for (const value of [null, 0, -0, -1, NaN, Infinity, 1.25, true, '54', undefined, 2_100_001]) {
    assert.throws(() => limited(value), bad);
  }
  assert.equal(reads, 0);
  const tree = createDisplayTree(option);
  option.maxNodes = 2_100_000;
  tree.set(row(1));
  assert.throws(() => tree.set(row(2)), full);
  const reference = createDisplayTree();
  const maximum = limited(2_100_000);
  for (const instance of [reference, maximum]) instance.load([row(1), row(2)]);
  assert.ok(reference.root() === maximum.root());
});

test('empty and disabled rows consume no nodes, failed cold load closes the reader and permits a clean retry', () => {
  const tiny = limited(1);
  tiny.load([row(1, 1, 'pending')]);
  tiny.set(row(2, 1, 'withdrawn'));
  assert.ok(tiny.root() === empty);
  assert.throws(() => tiny.set(row(3)), full);

  let read = 0;
  let closed = false;
  function* rows() {
    try {
      for (let i = 1; i <= 1000; i++) {
        read++;
        yield row(i);
      }
    } finally {
      closed = true;
    }
  }
  const tree = limited(54);
  assert.throws(() => tree.load(rows()), full);
  assert.ok(closed && read <= 2);
  assert.ok(tree.root() === empty && tree.path(1) === null);
  tree.load([row(2)]);
  tree.set(row(2));
  tree.set(row(Number.MAX_SAFE_INTEGER, 2));
  assert.ok(tree.path(2) === null && tree.path(Number.MAX_SAFE_INTEGER).length === 53);
});

test('batch loading and incremental changes agree at the exact shared-ancestor boundary', () => {
  for (const [positions, cost] of [
    [[1], 54], [[2, 3], 55], [[1, 2], 56], [[2, 4], 57],
    [[1, 2 ** 32 + 1], 87], [[1, Number.MAX_SAFE_INTEGER], 107],
  ]) {
    const rows = positions.map(seq => row(seq));
    const initial = limited(cost);
    initial.load(rows);
    const live = limited(cost);
    for (const item of rows) live.set(item);
    assert.ok(initial.root() === live.root());
    const small = limited(cost - 1);
    assert.throws(() => small.load(rows), full);
    assert.ok(small.root() === empty);
    for (const item of rows.slice(0, -1)) small.set(item);
    const before = small.root();
    const previous = small.path(positions[0]);
    assert.throws(() => small.set(rows.at(-1)), full);
    assert.ok(small.root() === before && same(previous, small.path(positions[0])));
    assert.ok(small.path(positions.at(-1)) === null);
  }
});

test('a failed move preserves both old positions, their paths and ownership until a removal frees space', () => {
  const tree = limited(55);
  tree.load([row(2), row(3)]);
  const old = tree.root();
  const left = tree.path(2);
  const right = tree.path(3);
  assert.throws(() => tree.set(row(4, 3)), full);
  assert.ok(tree.root() === old && tree.path(4) === null);
  assert.ok(same(left, tree.path(2)) && same(right, tree.path(3)));
  tree.set(row(5, 2, 'withdrawn'));
  tree.set(row(6, 3));
  tree.set(row(7));
  const expected = createDisplayTree();
  expected.load([row(6, 3), row(7)]);
  assert.ok(tree.root() === expected.root());
  assert.ok(tree.path(2) === null && tree.path(3) === null);
});

test('one capped group cannot borrow spare nodes or affect another group with the same owner and id', () => {
  const author = createOwner();
  const now = Date.now();
  const groups = Array.from({ length: 8 }, (_, i) => {
    const witness = createOwner();
    const pair = pairId('https://a' + i + '.invalid', 'https://b' + i + '.invalid');
    const pin = {
      pair, key: witness.owner, node: 'https://w' + i + '.invalid',
      stamp: randomBytes(16).toString('base64url'),
    };
    const record = signPost({
      owner: author.owner, id: 'shared', action: 'publish', version: 1, pair, text: 'sample',
      keywords: [], audience: 'public', expiresAt: null, contact: false,
    }, author.privateKey);
    const tree = limited(i === 0 ? 54 : 100);
    const seq = i + 1;
    tree.load([feedItem(seq, 'confirmed', toHead(record))]);
    const seal = signDisplay(pin, witness.privateKey, { tip: seq, root: tree.root(), at: now });
    return { tree, record, pin, proof: { seal, seq, siblings: tree.path(seq) } };
  });
  assert.throws(() => groups[0].tree.set(row(2)), full);
  for (const [i, { tree, pin, record, proof }] of groups.entries()) {
    assert.ok(tree.root() === proof.seal.body.root);
    assert.equal(verifyProof(pin, record, proof, now).tip, i + 1);
    const other = groups[(i + 1) % groups.length];
    assert.throws(() => verifyProof(pin, other.record, proof, now), { code: 'INVALID_RECORD' });
    assert.throws(() => verifyProof(pin, record, other.proof, now), { code: 'INVALID_RECORD' });
  }
});
