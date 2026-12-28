// One page from the selected entrance. Never substitute a newer version into
// the position or match evidence assigned to a different signed original.
import { performance } from 'node:perf_hooks';
import { newPeopleRequest, parsePeople, peopleMatch } from '../../core/people.mjs';
import { digest, list, localReader, maxFindMs, maxResultBytes, plain, verifyPage } from '../finder/index.mjs';
import { pairReader } from '../pair/index.mjs';

const fields = ['must', 'prefer', 'requestId', 'cursor', 'owner', 'limit'];
const maxBindings = 1024;
const lifetime = 120_000;

function requireInput(ok) {
  if (!ok) throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
}

// Pin conditions before the first attempt, including when a reply is lost.
// The directory remains authoritative for page assignments and cursor validity.
function bind(attempts, query, epoch, node) {
  const { requestId, must, prefer, limit, owner } = query;
  const [prefix, issued] = requestId.split('.');
  const now = Date.now();
  const expiry = Number(issued) + lifetime;
  if (prefix !== epoch || now >= expiry || Number(issued) > now + 30_000) return 'INVALID_INPUT';

  const key = digest([node, must, prefer, limit, owner]);
  const previous = attempts.get(requestId);
  if (previous) return previous.key === key ? null : 'INVALID_INPUT';
  if (attempts.size >= maxBindings) {
    for (const [id, entry] of attempts) if (entry.expiry <= now) attempts.delete(id);
    if (attempts.size >= maxBindings) return 'CAPACITY';
  }
  attempts.set(requestId, { key, expiry });
  return null;
}

function validPage(page, query) {
  if (!plain(page, ['scope', 'mode', 'requestId', 'records', 'cursor'])
      || page.scope !== 'local' || page.mode !== 'people' || page.requestId !== query.requestId
      || !list(page.records, query.limit)) return false;
  const { cursor } = page;
  return cursor === null || (typeof cursor === 'string' && cursor !== query.cursor
    && cursor.length > 0 && cursor.length <= 512 && cursor.isWellFormed()
    && !/\p{Cc}/u.test(cursor) && [...cursor].length <= 256);
}

function failure(code) {
  if (code === 'CAPACITY') return 'capacity';
  if (code === 'UNSUPPORTED' || code === 'UNSUPPORTED_VERSION') return 'unsupported';
  return 'unavailable';
}

// Validate order without rearranging ties. A new signed head observed anywhere
// in this page can invalidate an earlier version of the same post.
function candidatesFor(page, query, history, report) {
  const seen = new Set();
  const candidates = [];
  let previous;
  for (const record of page.records) {
    const item = history.observe(record, undefined, report);
    if (!item) continue;
    const body = item.record.body;
    const match = peopleMatch(body, query);
    if (!match) continue;
    // NUL is outside the ID alphabet. Preserve the order of IDs (including
    // prefixes), then order identical IDs by their independent origin groups.
    const key = query.owner ? body.id + '\0' + (body.pair ?? '') : body.owner;
    if (seen.has(key) || (previous && match.rank > previous.rank)) return null;
    if (query.owner && match.rank === previous?.rank && key < previous.key) return null;
    seen.add(key);
    previous = { key, rank: match.rank };
    candidates.push(item);
  }
  return candidates;
}

export function createPeopleFinder(options) {
  requireInput(plain(options, ['local', 'remote'], ['local']));
  const { local } = options;
  const reader = Object.hasOwn(options, 'remote') ? pairReader(options) : localReader(local);
  const epoch = local.peopleEpoch;
  return peopleReader(reader, epoch, () => local.peopleEpoch === epoch);
}

// Mesh supplies a different search action and chooses the two read sources
// from each signed candidate. Query semantics and retry binding stay here.
export function peopleReader(reader, epoch, stillCurrent, attempts = new Map()) {
  const { node, scope, history } = reader;

  async function find(input) {
    const deadline = performance.now() + maxFindMs;
    requireInput(plain(input, fields, ['must']));
    const supplied = Object.hasOwn(input, 'requestId');
    requireInput(supplied || !Object.hasOwn(input, 'cursor'));
    let requestId = supplied ? input.requestId : null;
    if (!supplied && epoch !== undefined) requestId = newPeopleRequest(epoch);
    const request = { limit: 5, ...input, mode: 'people', requestId };
    const query = supplied || epoch !== undefined ? parsePeople(request) : null;

    const base = { node, scope, requestId, records: [], evidence: [], cursor: null };
    const stop = code => ({ ...base, status: failure(code), code });
    if (epoch === undefined) return stop('UNSUPPORTED');
    if (!stillCurrent()) return stop('INVALID_INPUT');
    let code = bind(attempts, query, epoch, node);
    if (code) return stop(code);
    const report = reason => {
      if (!code || reason === 'CAPACITY') code = reason;
    };
    // Keep the validated wire spelling separate from the normalized evidence
    // query. Lowercasing a legal UTF-8 term can increase its byte length.
    const page = await reader.search(structuredClone(request), deadline, report);
    if (!validPage(page, query)) return stop(code ?? 'UNAVAILABLE');
    const { cursor } = page;
    const count = page.records.length;

    const candidates = candidatesFor(page, query, history, report);
    if (!candidates) return stop('UNAVAILABLE');
    const results = await verifyPage(reader, candidates, deadline, {
      people: true, report, atCapacity: () => code === 'CAPACITY',
    });
    const checked = [];
    let failures = 0;
    for (const candidate of candidates) {
      const { item, failed } = results.get(candidate) ?? {};
      if (failed) failures++;
      if (!item || item.head !== candidate.head || item.record.signature !== candidate.record.signature) continue;
      const evidence = peopleMatch(item.record.body, query);
      if (evidence && item.witnessed) evidence.witnessed = true;
      if (evidence && item.display) evidence.display = item.display;
      if (evidence) checked.push({ item, evidence });
    }

    const current = checked.filter(({ item }) => history.current(item));
    const records = current.map(({ item }) => item.record);
    const evidence = current.map(hit => hit.evidence);
    const incomplete = records.length !== count;
    let status = records.length ? 'found' : 'empty';
    if (incomplete || cursor !== null) status = 'partial';
    if (!records.length && code === 'CAPACITY') status = 'capacity';
    else if (failures && failures === count) status = 'unavailable';
    const result = { status, node, scope, requestId, records, evidence, cursor, incomplete };
    if (code === 'CAPACITY') result.code = code;
    if (Buffer.byteLength(JSON.stringify(result)) > maxResultBytes) return stop('CAPACITY');
    return result;
  }

  return { find };
}
