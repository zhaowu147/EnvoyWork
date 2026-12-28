// G7 public search only. Shared with the assistant without the subscription
// reader, the operator's database or any network access.
import { hash } from 'node:crypto';
import { types } from 'node:util';
import { toHead } from './index.mjs';
import {
  authenticate, copyFields, digestString, field, invalid, isOwner, origin, positive, signBytes,
} from './wire.mjs';

const depth = 53;
const maxItems = 1_000_000;
const nodeCeiling = 2_100_000;
const domain = 'envoywork.discovery.116.display';
const lifetime = 30_000;
const pinKeys = ['node', 'pair', 'stamp', 'key'];
const bodyKeys = ['at', 'key', 'node', 'pair', 'root', 'stamp', 'tip', 'until', 'v'];
const itemKeys = ['expiresAt', 'fingerprint', 'kind', 'seq', 'token'];
const inactive = new Set(['pending', 'conflict', 'expired', 'withdrawn']);

const digest = text => hash('sha256', text, 'base64url');
const parent = (left, right) => digest(domain + '.node\n' + left + right);
const leaf = item => digest(domain + '.leaf\n' + JSON.stringify(item));
const empty = [digest(domain + '.empty\n')];
for (let h = 0; h < depth; h++) empty.push(parent(empty[h], empty[h]));

// Arithmetic preserves all 53 bits, including positions above 2^32.
const sibling = index => index % 2 ? index - 1 : index + 1;
const up = index => Math.floor(index / 2);

function checkedItem(value) {
  const item = copyFields(value, itemKeys);
  const { seq, token, kind, fingerprint, expiresAt } = item;
  if (!positive(seq) || !digestString(token)) invalid();
  if (kind === 'confirmed') {
    if (!digestString(fingerprint) || !(expiresAt === null || positive(expiresAt))) invalid();
  } else if (!inactive.has(kind) || fingerprint !== null || expiresAt !== null) invalid();
  return item;
}

function capacity() {
  throw Object.assign(new Error('CAPACITY'), { code: 'CAPACITY' });
}

function nodeLimit(options) {
  if (options === undefined) return nodeCeiling;
  try {
    const { maxNodes } = copyFields(options, ['maxNodes']);
    if (!positive(maxNodes) || maxNodes > nodeCeiling) invalid();
    return maxNodes;
  } catch {
    throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
  }
}

function blank() {
  return { slots: new Map(), levels: Array.from({ length: depth + 1 }, () => new Map()) };
}

// Load one consistent current view, not a history. Folding whole levels
// avoids recomputing shared ancestors once per row during cold start.
function build(items, maxNodes) {
  const { slots, levels } = blank();
  // Both database readers normally supply confirmed rows only. Reuse the
  // final indexes for their uniqueness checks, with no duplicate full set.
  const skippedTokens = new Set();
  const skippedPositions = new Set();
  for (const input of items) {
    if (slots.size + skippedTokens.size >= maxItems) capacity();
    const item = checkedItem(input);
    if (slots.has(item.token) || levels[0].has(item.seq)
        || skippedTokens.has(item.token) || skippedPositions.has(item.seq)) invalid();
    if (item.kind === 'confirmed') {
      // Even a single occupied position needs one ancestor per level.
      // Stop reading a large view before its leaves alone exhaust the cap.
      if (slots.size + 1 + depth > maxNodes) capacity();
      slots.set(item.token, item.seq);
      levels[0].set(item.seq, leaf(item));
    } else {
      skippedTokens.add(item.token);
      skippedPositions.add(item.seq);
    }
  }
  let nodes = levels[0].size;
  for (let h = 0; h < depth; h++) {
    const from = levels[h];
    const to = levels[h + 1];
    for (const index of from.keys()) {
      const upper = up(index);
      if (to.has(upper)) continue;
      if (++nodes > maxNodes) capacity();
      const left = upper * 2;
      to.set(upper, parent(from.get(left) ?? empty[h], from.get(left + 1) ?? empty[h]));
    }
  }
  return { slots, levels };
}

// Stage only changed nodes. When moving an item, the two paths first meet
// as siblings. Use the updated sibling and compute their shared suffix once.
function branch(levels, index, value, { movingTo, removed } = {}) {
  const changes = [];
  for (let h = 0; h <= depth; h++) {
    changes.push({ index, value });
    if (h === depth) break;
    const other = sibling(index);
    if (other === movingTo) break;
    const peer = removed?.[h]?.index === other ? removed[h].value : levels[h].get(other);
    if (value !== undefined || peer !== undefined) {
      const own = value ?? empty[h];
      const side = peer ?? empty[h];
      value = index % 2 ? parent(side, own) : parent(own, side);
    }
    index = up(index);
    if (movingTo !== undefined) movingTo = up(movingTo);
  }
  return changes;
}

function update({ levels, slots }, item, maxNodes) {
  const { token, seq } = item;
  const prior = slots.get(token);
  const confirmed = item.kind === 'confirmed';
  const value = confirmed ? leaf(item) : undefined;
  if (prior !== undefined && seq < prior) invalid();
  if (levels[0].has(seq)) {
    if (seq === prior && value === levels[0].get(seq)) return;
    invalid();
  }
  if (prior === undefined && !confirmed) return;
  if (prior === undefined && slots.size >= maxItems) capacity();
  const removed = prior === undefined ? []
    : branch(levels, prior, undefined, { movingTo: confirmed ? seq : undefined });
  const added = confirmed ? branch(levels, seq, value, { removed }) : [];
  // Check final occupancy before changing any index, even for sparse moves.
  let nodes = 0;
  for (const level of levels) nodes += level.size;
  for (const changes of [removed, added]) {
    for (let h = 0; h < changes.length; h++) {
      const entry = changes[h];
      if (levels[h].has(entry.index)) nodes--;
      if (entry.value !== undefined) nodes++;
    }
  }
  if (nodes > maxNodes) capacity();
  for (const changes of [removed, added]) {
    for (let h = 0; h < changes.length; h++) {
      const { index, value } = changes[h];
      if (value === undefined) levels[h].delete(index);
      else levels[h].set(index, value);
    }
  }
  if (confirmed) slots.set(token, seq);
  else slots.delete(token);
}

export function createDisplayTree(options) {
  const maxNodes = nodeLimit(options);
  let tree = blank();
  let fresh = true;
  let loading = false;

  function load(items) {
    if (!fresh || loading) invalid();
    loading = true;
    try {
      if (typeof items?.[Symbol.iterator] !== 'function') invalid();
      tree = build(items, maxNodes);
      fresh = false;
    } finally {
      loading = false;
    }
  }

  function set(input) {
    if (loading) invalid();
    update(tree, checkedItem(input), maxNodes);
    fresh = false;
  }

  function path(seq) {
    if (!positive(seq)) invalid();
    if (!tree.levels[0].has(seq)) return null;
    const result = [];
    for (let h = 0; h < depth; h++) {
      result.push(tree.levels[h].get(sibling(seq)) ?? null);
      seq = up(seq);
    }
    return result;
  }

  const root = () => tree.levels[depth].get(0) ?? empty[depth];
  return Object.freeze({ load, set, root, path });
}

function checkedPin(input) {
  const pin = copyFields(input, pinKeys);
  if (!origin(pin.node) || !digestString(pin.pair) || !isOwner(pin.key)
      || typeof pin.stamp !== 'string' || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(pin.stamp)) invalid();
  return pin;
}

function checkView({ at, tip, root }) {
  if (!positive(at) || !positive(at + lifetime) || !digestString(root)
      || !Number.isSafeInteger(tip) || tip < 0 || Object.is(tip, -0)
      || (tip === 0 && root !== empty[depth])) invalid();
}

const bytes = body => Buffer.from(domain + '\n' + JSON.stringify(body), 'utf8');

export function signDisplay(pin, privateKey, view) {
  const fixed = checkedPin(pin);
  const data = copyFields(view, ['at', 'root', 'tip']);
  checkView(data);
  const body = copyFields({ ...fixed, ...data, v: 9, until: data.at + lifetime }, bodyKeys);
  return { body, signature: signBytes(fixed.key, privateKey, bytes(body)) };
}

export function verifyDisplay(pin, seal, now = Date.now()) {
  const fixed = checkedPin(pin);
  const { body: input, signature } = copyFields(seal, ['body', 'signature']);
  const body = copyFields(input, bodyKeys);
  checkView(body);
  if (body.v !== 9 || pinKeys.some(key => body[key] !== fixed[key])
      || !positive(now) || body.until !== body.at + lifetime
      || body.at - now > 2000 || now >= body.until) invalid();
  authenticate(fixed.key, signature, bytes(body));
  return body;
}

export function verifyProof(pin, record, proof, now = Date.now()) {
  const { seal, seq, siblings } = copyFields(proof, ['seal', 'seq', 'siblings']);
  if (!positive(seq) || types.isProxy(siblings) || !Array.isArray(siblings)
      || siblings.length !== depth || Object.getPrototypeOf(siblings) !== Array.prototype
      || Reflect.ownKeys(siblings).length !== depth + 1) invalid();
  const body = verifyDisplay(pin, seal, now);
  if (seq > body.tip) invalid();
  const head = toHead(record);
  if (head.action !== 'publish' || head.pair !== body.pair
      || (head.expiresAt !== null && Math.max(now, body.at) >= head.expiresAt)) invalid();
  // Reconstruct the G6 leaf from the authenticated record alone. No operator
  // subscription code, supplied token or claimed item is needed by a reader.
  let value = leaf({
    expiresAt: head.expiresAt, fingerprint: digest(head.signature), kind: 'confirmed', seq,
    token: digest(JSON.stringify([head.pair, head.owner, head.id])),
  });
  let index = seq;
  let end = body.tip;
  for (let h = 0; h < depth; h++) {
    const other = field(siblings, h);
    if (other !== null && (!digestString(other) || other === empty[h]
        || sibling(index) > end || (h === 0 && sibling(index) === 0))) invalid();
    const peer = other ?? empty[h];
    value = index % 2 ? parent(peer, value) : parent(value, peer);
    index = up(index);
    end = up(end);
  }
  if (value !== body.root) invalid();
  return body;
}
