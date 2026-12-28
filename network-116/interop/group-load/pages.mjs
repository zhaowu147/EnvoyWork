// Per-find attribution survives overlapping HTTP operations. Request objects
// and search words are never copied into the anonymous report.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { isDeepStrictEqual as same } from 'node:util';

export function traffic() {
  return {
    searches: 0, searchBytes: 0, witness: 0, metadata: 0, unexpected: 0, refused: 0,
    groups: [0, 1].map(() => ({ a: 0, b: 0, readBytes: 0, proved: 0, live: 0 })),
  };
}

export function tracker(stack, { index, groups }) {
  const contexts = new AsyncLocalStorage();
  const pending = new WeakMap();
  const origins = new Map();
  for (const [group, { a, b }] of groups.entries()) {
    origins.set(a, { group, station: 'a' });
    origins.set(b, { group, station: 'b' });
  }
  function begin({ request }) {
    const row = contexts.getStore();
    if (!row) return;
    const node = 'http://' + request.getHeader('host');
    const origin = origins.get(node);
    if (request.path === '/v6/search' && node === index) {
      row.searches++;
      pending.set(request, { row });
    } else if (request.path === '/v1/read' && origin) {
      row.groups[origin.group][origin.station]++;
      pending.set(request, { row, group: origin.group });
    } else if (request.path === '/v7/check') row.witness++;
    else if (request.method === 'GET' && (origin || node === index)) row.metadata++;
    else row.unexpected++;
  }
  function finish({ request, response }) {
    const event = pending.get(request);
    if (!event) return;
    const { row, group } = event;
    if (response.statusCode === 429) row.refused++;
    const bytes = Number(response.headers['content-length']);
    if (Number.isSafeInteger(bytes) && bytes > 0) {
      if (group === undefined) row.searchBytes += bytes;
      else row.groups[group].readBytes += bytes;
    }
  }
  for (const [name, listener] of [['http.client.request.start', begin], ['http.client.response.finish', finish]]) {
    subscribe(name, listener);
    stack.defer(() => unsubscribe(name, listener));
  }
  return (row, client, term) => contexts.run(row, () => client.find({ must: [[term]], limit: 5 }));
}

function validProof({ at, tip, until }, now) {
  return Number.isSafeInteger(tip) && tip > 0 && Number.isSafeInteger(at)
    && at <= now + 2000 && until === at + 30_000 && now < until;
}

// The staged assistant verifies the proof. The driver independently checks
// each returned signed object against the exact originals, including edits.
export function classify(result, expected, index, row, now = Date.now()) {
  const { status, records, evidence, cursor } = result;
  if (result.node !== index || result.scope !== 'mesh' || result.coverage !== 'local'
      || !Array.isArray(records) || !Array.isArray(evidence) || records.length !== evidence.length
      || records.length > 5 || cursor !== null || row.searches > 1 || row.witness || row.unexpected) {
    return 'wrong';
  }
  if (['capacity', 'unavailable', 'unsupported'].includes(status)) {
    if (records.length) return 'wrong';
    return status === 'capacity' ? 'capacity' : 'failed';
  }
  if (row.searches !== 1 || !row.searchBytes) return 'wrong';
  const seen = new Set();
  for (const [i, record] of records.entries()) {
    const offset = expected.findIndex(item => same(item, record));
    const proof = evidence[i]?.display;
    if (offset < 0 || seen.has(offset) || !evidence[i] || evidence[i].witnessed !== undefined
        || (proof !== undefined && (!proof || !validProof(proof, now)))) return 'wrong';
    seen.add(offset);
    const group = row.groups[offset < 2 ? 0 : 1];
    if (proof) group.proved++;
    else group.live++;
  }
  for (const { a, b, live } of row.groups) {
    if (a < live || b < live || (status === 'found' && (a !== live || b !== live))) return 'wrong';
  }
  if (status === 'partial' && records.length < 5) return 'partial';
  if (status === 'found' && records.length === 5 && !result.incomplete && !result.code) return 'complete';
  return 'wrong';
}

export async function measure(query, client, block, term, index) {
  const row = traffic();
  let result;
  try {
    result = await query(row, client, term);
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT';
    const status = error?.code === 'CAPACITY' ? 'capacity' : timedOut ? 'timeout' : 'failed';
    return { row, status, failure: status === 'failed' ? 'thrown' : null };
  }
  const status = classify(result, block.expected, index, row);
  const failure = status === 'failed' ? result.status : null;
  return { row, status, failure, limited: result.code === 'CAPACITY' };
}

export async function vetoCheck(query, control, catalog, probes) {
  const row = traffic();
  assert.ok(await probes.vetoed());
  const result = await query(row, control, catalog.blocked.body.text);
  assert.ok(result.status === 'partial' && !result.records.length && !result.evidence.length);
  assert.ok(row.searches === 1 && row.searchBytes > 0 && !row.unexpected && !row.witness);
  assert.ok(row.groups.every(group => !group.a && !group.b));
  return { blocked: 1, searches: row.searches, originalReads: 0 };
}
