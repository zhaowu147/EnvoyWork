// Local G8 tree measurements. No database, network, files or user inputs.
import assert from 'node:assert/strict';
import { hash, randomBytes } from 'node:crypto';
import { createOwner, pairId, signPost, toHead } from '../index.mjs';
import { feedItem } from '../feed.mjs';
import { createDisplayTree, signDisplay, verifyProof } from '../display.mjs';

const records = 110_000;
const samples = 256;
const digest = text => hash('sha256', text, 'base64url');
const round = n => Math.round(n * 1000) / 1000;

function memory() {
  global.gc?.();
  const { heapUsed, rss } = process.memoryUsage();
  return { heapUsed, rss };
}

// Independent count for seq = 1 + i * stride. At width 2^h the quotient
// positions are either all distinct, or fill the interval without gaps.
function occupied(count, stride) {
  if (count === 0) return 0;
  const last = 1 + (count - 1) * stride;
  let nodes = 0;
  for (let width = 1; width <= 2 ** 53; width *= 2) {
    const span = Math.floor(last / width) - Math.floor(1 / width) + 1;
    nodes += Math.min(span, count);
  }
  return nodes;
}

function capacity(maxNodes, stride) {
  let low = 0;
  let high = 1_000_000;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (occupied(mid, stride) <= maxNodes) low = mid;
    else high = mid - 1;
  }
  return low;
}

function counts(groups, skewed) {
  if (!skewed) return Array(groups).fill(records / groups);
  const largest = 99_000;
  const remainder = records - largest;
  return [largest, ...Array.from({ length: groups - 1 }, (_, i) =>
    Math.floor(remainder / (groups - 1)) + Number(i < remainder % (groups - 1)))];
}

function prepare(group, size, stride, probes, author) {
  const { owner: key, privateKey } = createOwner();
  const pair = pairId('https://a' + group + '.invalid', 'https://b' + group + '.invalid');
  const pin = {
    pair, key, node: 'https://w' + group + '.invalid', stamp: randomBytes(16).toString('base64url'),
  };
  const inputs = [];
  const rows = [];
  const tip = 1 + (size - 1) * stride;
  for (let i = 0; i < size; i++) {
    const seq = 1 + i * stride;
    // Spread real, signed probe records across the tree, including both ends.
    const next = Math.floor(inputs.length * (size - 1) / (probes - 1));
    if (i === next) {
      const record = signPost({
        owner: author.owner, id: String(inputs.length), action: 'publish', version: 1, pair,
        text: 'synthetic', keywords: [], audience: 'public', contact: false, expiresAt: null,
      }, author.privateKey);
      inputs.push({ record, seq });
      rows.push(feedItem(seq, 'confirmed', toHead(record)));
    } else {
      rows.push({
        seq, kind: 'confirmed', expiresAt: null, token: digest(pair + ':' + i),
        fingerprint: digest('synthetic-' + seq),
      });
    }
  }
  assert.equal(inputs.length, probes);
  return { pin, privateKey, inputs, rows, tip };
}

function timings(ms) {
  const sorted = ms.toSorted((a, b) => a - b);
  const p = fraction => round(sorted[Math.ceil(fraction * sorted.length) - 1] * 1000);
  return { count: ms.length, totalMs: round(ms.reduce((a, b) => a + b, 0)), p50Us: p(0.5), p95Us: p(0.95) };
}

function prove(ready) {
  const paths = [];
  const checks = [];
  const sizes = [];
  for (const { tree, pin, privateKey, inputs, tip } of ready) {
    const seal = signDisplay(pin, privateKey, { tip, root: tree.root(), at: Date.now() });
    for (const { seq, record } of inputs) {
      const start = performance.now();
      const siblings = tree.path(seq);
      paths.push(performance.now() - start);
      const proof = { seal, seq, siblings };
      sizes.push(Buffer.byteLength(JSON.stringify(proof)));
      const before = performance.now();
      const body = verifyProof(pin, record, proof);
      checks.push(performance.now() - before);
      assert.ok(body.tip === tip && body.root === tree.root());
    }
  }
  assert.ok(sizes.length > 0 && Math.max(...sizes) <= 6144);
  return {
    path: timings(paths), verify: timings(checks),
    proofBytes: { min: Math.min(...sizes), max: Math.max(...sizes) },
  };
}

function measure(groups, skewed, stride) {
  const maxNodes = Math.floor(2_100_000 / groups);
  const countsByGroup = counts(groups, skewed);
  assert.equal(countsByGroup.reduce((a, b) => a + b), records);
  const required = countsByGroup.map(count => occupied(count, stride));
  const before = memory();
  const author = createOwner();
  const ready = [];
  const loadMs = [];
  let accepted = 0;
  for (const [group, count] of countsByGroup.entries()) {
    const { rows, ...context } = prepare(group, count, stride, samples / groups, author);
    const tree = createDisplayTree({ maxNodes });
    const start = performance.now();
    let limited = false;
    try {
      tree.load(rows);
    } catch (error) {
      if (error.code !== 'CAPACITY') throw error;
      limited = true;
    }
    loadMs.push(performance.now() - start);
    rows.length = 0; // Exclude the synthetic input batch from the retained sample.
    assert.equal(limited, required[group] > maxNodes);
    if (limited) {
      assert.ok(tree.root() === createDisplayTree().root() && tree.path(1) === null);
    } else {
      accepted += count;
      ready.push({ tree, ...context });
    }
  }
  const loaded = memory();
  const proofs = prove(ready);
  assert.equal(proofs.verify.count, ready.length * samples / groups);
  return {
    groups, largestGroup: countsByGroup[0], stride, maxNodes,
    maxRowsAtStride: capacity(maxNodes, stride),
    largestNodesNeeded: Math.max(...required),
    totalNodesNeeded: required.reduce((a, b) => a + b),
    accepted, excluded: records - accepted, limitedGroups: groups - ready.length,
    loadMs: { total: round(loadMs.reduce((a, b) => a + b)), slowest: round(Math.max(...loadMs)) },
    memoryBytes: { before, loaded }, ...proofs,
  };
}

try {
  const scenarios = [
    measure(1, false, 1), measure(2, false, 1), measure(8, false, 1),
    measure(8, false, 64), measure(8, true, 1), measure(8, true, 2),
  ];
  console.log(JSON.stringify({ records, samples, gc: Boolean(global.gc), scenarios }));
} catch {
  console.log(JSON.stringify({ failed: 1 }));
  process.exitCode = 1;
}
