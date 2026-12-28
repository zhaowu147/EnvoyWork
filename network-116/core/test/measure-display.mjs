import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { feedItem } from '../feed.mjs';

const count = 110_000;
const rounds = 100;
const digest = value => createHash('sha256').update(value).digest('base64url');

function memory() {
  global.gc?.();
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed };
}

async function measure() {
  const { createDisplayTree, signDisplay, verifyProof } = await import('../display.mjs');
  const ms = {};
  function timed(name, operation, iterations = 1) {
    const start = performance.now();
    let result;
    for (let i = 0; i < iterations; i++) result = operation(i);
    ms[name] = performance.now() - start;
    return result;
  }

  const tree = createDisplayTree();
  const bytes = { initial: memory() };
  const witness = createOwner();
  const author = createOwner();
  const pair = pairId('http://127.0.0.1:8101', 'http://127.0.0.1:8102');
  const pin = {
    node: 'http://127.0.0.1:8103', pair, key: witness.owner,
    stamp: randomBytes(16).toString('base64url'),
  };
  const expiresAt = Date.now() + 3_600_000;
  function record(id, version) {
    const base = { owner: author.owner, id: String(id), pair, version };
    if (version === 3) return signPost({ ...base, action: 'withdraw' }, author.privateKey);
    return signPost({
      ...base, action: 'publish', text: 'sample ' + version,
      keywords: ['sample'], audience: 'public', expiresAt, contact: false,
    }, author.privateKey);
  }

  // Only the first cohort needs signed records. The rest model opaque confirmed rows.
  let items = timed('generate', () => Array.from({ length: count }, (_, i) =>
    i < rounds ? feedItem(i + 1, 'confirmed', toHead(record(i, 1))) : {
      seq: i + 1, kind: 'confirmed', expiresAt,
      token: digest('item-' + i), fingerprint: digest('signature-' + i),
    }));
  bytes.beforeLoad = memory();
  timed('load', () => tree.load(items));
  bytes.afterLoad = memory();
  items = null;
  bytes.withoutInput = memory();

  const makeBatch = (offset, version, startId) => Array.from({ length: rounds }, (_, i) =>
    feedItem(offset + i + 1, version === 3 ? 'withdrawn' : 'confirmed',
      toHead(record(startId + i, version))));
  const added = makeBatch(count, 1, count);
  const edited = makeBatch(count + rounds, 2, 0);
  const withdrawn = makeBatch(count + 2 * rounds, 3, 0);
  function apply(name, batch) {
    const before = tree.root();
    timed(name, i => tree.set(batch[i]), rounds);
    assert.notEqual(tree.root(), before);
  }
  apply('add', added);
  for (const item of added) assert.equal(tree.path(item.seq).length, 53);
  apply('edit', edited);
  for (let i = 0; i < rounds; i++) {
    assert.equal(tree.path(i + 1), null);
    assert.equal(tree.path(edited[i].seq).length, 53);
  }

  const at = Date.now();
  const tip = edited.at(-1).seq;
  const root = timed('root', () => tree.root(), rounds);
  const paths = [];
  timed('path', i => { paths[i] = tree.path(edited[i].seq); }, rounds);
  const seal = timed('signDisplay', () =>
    signDisplay(pin, witness.privateKey, { tip, root, at }), rounds);
  const proofs = edited.map(({ seq }, i) => ({ seal, seq, siblings: paths[i] }));
  const records = edited.map((_, i) => record(i, 2));
  const verified = timed('verifyProof', i => verifyProof(pin, records[i], proofs[i]), rounds);
  assert.equal(verified.root, root);
  const sizes = proofs.map(proof => Buffer.byteLength(JSON.stringify(proof)));
  assert.ok(Math.max(...sizes) <= 6144);

  apply('withdraw', withdrawn);
  for (let i = 0; i < rounds; i++) {
    assert.equal(tree.path(i + 1), null);
    assert.equal(tree.path(edited[i].seq), null);
    assert.equal(tree.path(withdrawn[i].seq), null);
  }
  bytes.final = memory();
  return {
    count, rounds, gc: Number(Boolean(global.gc)), totalMs: ms, memoryBytes: bytes,
    proofBytes: { min: Math.min(...sizes), max: Math.max(...sizes) },
  };
}

try {
  console.log(JSON.stringify(await measure()));
} catch {
  console.log(JSON.stringify({ failed: 1 }));
  process.exitCode = 1;
}
