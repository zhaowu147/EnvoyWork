import { isId, pairId } from '../../core/index.mjs';
import { check, current, deadline, same, signed } from './records.mjs';

const statuses = ['pending', 'published', 'withdrawn', 'conflict'];
const maxBytes = 128 * 1024;

function intact(ok) {
  check(ok, 'INVALID_STATE');
}

function sameTarget(value, { node, peer, pair }) {
  return value?.node === node && value.peer === peer && value.pair === pair
    && value.schema === (pair ? 3 : 1);
}

function validate(value, target, owner, id, historical = false) {
  intact(sameTarget(value, target) && statuses.includes(value.status));
  const { record, base, issuedAt, until, acknowledged, retried, prior, observed } = value;
  const { body } = signed(record, owner, id, target.pair);
  intact(typeof acknowledged === 'boolean' && typeof retried === 'boolean');
  if (base === null) {
    intact(body.version === 1 && body.action === 'publish');
  } else {
    const previous = signed(base, owner, id, target.pair).body;
    intact(previous.action === 'publish' && previous.version + 1 === body.version);
  }
  intact(Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt < until);
  intact(until === deadline(issuedAt, body, base));
  if (value.status === 'published') intact(body.action === 'publish');
  if (value.status === 'withdrawn') intact(body.action === 'withdraw');
  if (observed !== null) {
    intact(value.status === 'conflict' && Number.isSafeInteger(observed.version)
      && observed.version > 0 && (observed.action === 'withdraw'
        || (observed.action === 'publish' && observed.version >= body.version))
      && typeof observed.signature === 'string');
  }
  // Only an explicitly confirmed withdrawal can displace an unresolved edit.
  // Its original target, base, authorization, receipt and signature remain local.
  if (prior !== null) {
    intact(!historical && body.action === 'withdraw' && prior?.record?.body?.action === 'publish');
    validate(prior, target, owner, id, true);
  }
}

function slot(input, target, owner, id) {
  intact(Number.isSafeInteger(input?.revision) && input.revision > 0 && isId(id));
  intact(Buffer.byteLength(JSON.stringify(input.value)) <= maxBytes);
  validate(input.value, target, owner, id);
  return { revision: input.revision, value: structuredClone(input.value) };
}

function agrees(value, record) {
  const { version } = record.body;
  const known = value.observed ?? value.record.body;
  if (known.action === 'withdraw' || value.record.body.action === 'withdraw') return false;
  if (known.version !== version) return known.version < version;
  if (value.observed) {
    // A higher signed version superseding our operation differs from two
    // competing signatures at the same version. Only the former can be used.
    return known.version > value.record.body.version && known.signature === record.signature;
  }
  return value.status !== 'conflict' && value.record.signature === record.signature;
}

// Read both local journal partitions, including a currently unreachable site.
// Invalid storage is not a missing record. The caller must pause on failure.
export function allowsKnownPost(host, target, record) {
  const { node, pair, peer } = target;
  const { owner, id } = record.body;
  const nodes = pair ? [node, peer] : [node];
  for (const site of nodes) {
    const saved = host.get(site, id);
    if (saved === null) continue;
    const stored = saved.value;
    const ownTarget = { node: site, pair: stored.pair, peer: stored.peer };
    if (stored.pair !== undefined) intact(pairId(site, stored.peer) === stored.pair);
    else intact(stored.peer === undefined);
    const { value } = slot(saved, ownTarget, owner, id);
    if (value.pair === pair && !agrees(value, record)) return false;
  }
  return true;
}

export function journal(host, target, owner) {
  const { node, peer, pair } = target;
  async function load(id) {
    const saved = await host.get(node, id);
    return saved === null ? null : slot(saved, target, owner, id);
  }

  // Local evidence only. A change of posting site must not bypass a signed
  // withdrawal, an already newer version or a fork known to this host.
  async function compatible(record) {
    if (!pair || record.body.action === 'withdraw') return true;
    const { id } = record.body;
    const other = { node: peer, peer: node, pair };
    const saved = await host.get(peer, id);
    if (!saved || saved.value?.record?.body?.pair !== pair) return true;
    const { value } = slot(saved, other, owner, id);
    return agrees(value, record);
  }

  async function save(previous, value) {
    const { id } = value.record.body;
    const revision = previous?.revision ?? 0;
    validate(value, target, owner, id);
    check(Buffer.byteLength(JSON.stringify(value)) <= maxBytes, 'CAPACITY');
    const result = await host.put(node, id, revision, structuredClone(value));
    intact(result?.revision === revision + 1 && same(result.value, value));
    return { revision: result.revision, value };
  }

  async function list() {
    const rows = await host.list(node);
    check(Array.isArray(rows) && rows.length <= 128, 'CAPACITY');
    return rows.filter(row => sameTarget(row.value, target))
      .map(row => summary(slot(row, target, owner, row.id).value));
  }

  return { load, save, list, compatible };
}

export function nextOperation({ node, peer, pair }, record, base, issuedAt, until, old) {
  let prior = null;
  if (record.body.action === 'withdraw' && old) {
    if (old.record.body.action === 'publish' && old.status !== 'published') prior = old;
    else prior = old.prior;
  }
  return {
    schema: pair ? 3 : 1, node, ...(pair && { peer, pair }),
    status: 'pending', record, base, issuedAt, until,
    acknowledged: false, retried: false, prior, observed: null,
  };
}

export function summary(value, status = value.status, reason) {
  const { owner, id, version, action } = value.record.body;
  if (status === 'published' && !current(value.record)) {
    status = 'pending';
    reason = 'EXPIRED';
  }
  return {
    status, node: value.node, owner, id, version, acknowledged: value.acknowledged,
    ...(value.pair && { scope: 'local', pair: value.pair, peer: value.peer }),
    action: action === 'withdraw' ? 'withdraw' : version === 1 ? 'publish' : 'edit',
    ...(value.prior && { priorVersion: value.prior.record.body.version }),
    ...(reason && { reason }),
  };
}

export function withinAuthorization(value) {
  const now = Date.now();
  return value.issuedAt <= now && now < value.until;
}

// Persist a lower bound after seeing another valid signature. A future stale
// read must not reset that bound, even when the last local operation lost.
export async function conflict(store, entry, record) {
  const value = entry.value;
  let observed = value.observed;
  if (value.status === 'withdrawn') return summary(value, 'conflict');
  if (record && observed?.action !== 'withdraw'
      && (record.body.action === 'withdraw'
        || record.body.version >= (observed?.version ?? value.record.body.version))) {
    const { version, action } = record.body;
    observed = { version, action, signature: record.signature };
  }
  if (value.status !== 'conflict' || !same(observed, value.observed)) {
    await store.save(entry, { ...value, status: 'conflict', observed });
  }
  return summary(value, 'conflict');
}
