import { performance } from 'node:perf_hooks';
import { verifyPost } from '../core/index.mjs';
import { checkRoute } from '../core/mail.mjs';
import { parsePeople, peopleMatch } from '../core/people.mjs';
import { batchKeys, validReadKey } from './batch.mjs';
import { markRead } from './metrics.mjs';
import { fail, limitOf } from './wire.mjs';

const directoryErrors = new Set(['INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT', 'UNSUPPORTED']);
const maxLimit = 50;
const defaultLimit = 20;
const termBytes = 96;
const termCount = 8;
const anyPair = Symbol('mesh');

export const searchSchema = {
  type: 'object',
  properties: {
    terms: {
      type: 'array', minItems: 1, maxItems: termCount,
      items: {
        type: 'string', minLength: 1, maxLength: termBytes, pattern: '\\S',
        description: 'Nonblank, no NUL, at most 96 UTF-8 bytes.',
      },
    },
    limit: { type: 'integer', minimum: 1, maximum: maxLimit, default: defaultLimit },
    cursor: { type: 'string', minLength: 1 },
  },
  required: ['terms'],
  additionalProperties: false,
};

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function fields(value, allowed) {
  return object(value) && Object.keys(value).every(key => allowed.includes(key));
}

function validTerm(term) {
  return typeof term === 'string' && term.isWellFormed() && term.trim().length > 0
    && !term.includes('\0') && Buffer.byteLength(term) <= termBytes;
}

function candidate(record, pair) {
  const body = verifyPost(record);
  if (body.action !== 'publish' || (body.expiresAt !== null && body.expiresAt <= Date.now())
      || (pair === anyPair ? !body.pair : body.pair !== pair)) fail('UNAVAILABLE');
  return body;
}

// Use the same literal matching as directory/search.mjs. Keep different
// originals from different groups even when both use the same owner and id.
function validIndexPosts(page, query, verify) {
  const { cursor } = page;
  if (cursor !== null && (cursor === query.cursor || cursor.length > 4096
      || !cursor.isWellFormed() || /\p{Cc}/u.test(cursor))) return false;
  const normalize = text => text.normalize('NFC').toLowerCase().normalize('NFC');
  const terms = query.terms.map(term => normalize(term.trim()));
  const seen = new Set();
  for (const record of page.records) {
    const body = verify(record);
    if (body.action !== 'publish') return false;
    const key = [body.pair, body.owner, body.id].join('/');
    const fields = [body.text, ...body.keywords].map(normalize);
    if (seen.has(key) || !terms.every(term => fields.some(value => value.includes(term)))) return false;
    seen.add(key);
  }
  return true;
}

function search(directory, input, validate) {
  if (!fields(input, ['terms', 'limit', 'cursor'])) fail('INVALID_INPUT');
  const { terms, limit = defaultLimit, cursor } = input;
  if (!Array.isArray(terms) || terms.length < 1 || terms.length > termCount || !terms.every(validTerm)
      || !Number.isInteger(limit) || limit < 1 || limit > maxLimit
      || (cursor !== undefined && (typeof cursor !== 'string' || !cursor))) fail('INVALID_INPUT');
  const page = directory.search(input);
  if (!fields(page, ['records', 'cursor']) || !Array.isArray(page.records) || page.records.length > limit
      || !(page.cursor === null || (typeof page.cursor === 'string' && page.cursor))) {
    fail('UNAVAILABLE');
  }
  try {
    if (validate(page)) return { records: page.records, cursor: page.cursor };
  } catch {
    // Never expose an index signature failure as a caller error.
  }
  fail('UNAVAILABLE');
}

export function searchIndex(index, input, verify) {
  return search(index, input, page => validIndexPosts(page, input, verify));
}

function validPeoplePage(page, query, pair) {
  if (!fields(page, ['mode', 'requestId', 'records', 'cursor'])
      || Object.keys(page).length !== 4 || page.mode !== 'people' || page.requestId !== query.requestId
      || !Array.isArray(page.records) || page.records.length > query.limit) return false;
  const { cursor } = page;
  if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor === query.cursor
      || cursor.length > 512 || !cursor.isWellFormed() || /\p{Cc}/u.test(cursor)
      || [...cursor].length > 256)) return false;

  const seen = new Set();
  let previous;
  for (const record of page.records) {
    const body = candidate(record, pair);
    // NUL sorts before every legal id character, including in prefix ties.
    const key = query.owner ? body.id + '\0' + (body.pair ?? '') : body.owner;
    const match = peopleMatch(body, query);
    if (!match || seen.has(key) || (previous && match.rank > previous.rank)) return false;
    if (query.owner && match.rank === previous?.rank && key <= previous.key) return false;
    seen.add(key);
    previous = { rank: match.rank, key };
  }
  return true;
}

function peopleSearch(directory, input, pair, advertised) {
  const query = parsePeople(input);
  if (!advertised) fail('UNSUPPORTED');
  // A changed backend cannot silently replace the directory or signed index epoch.
  if (directory.peopleEpoch !== advertised) fail('UNAVAILABLE');
  const [epoch, issued] = query.requestId.split('.');
  const age = Date.now() - Number(issued);
  if (epoch !== advertised || age < -30_000 || age >= 120_000) fail('INVALID_INPUT');

  // The directory parses the original wire shape inside its own trust boundary.
  // Preserve its explicit refusals, but never blame a caller for a bad reply.
  const page = directory.search(input);
  try {
    if (validPeoplePage(page, query, pair)) return page;
  } catch {
    // A malformed or invalidly signed candidate invalidates the whole page.
  }
  fail('UNAVAILABLE');
}

// The operator supplies a synchronous local view, never a network client.
// The approved pin belongs to that view and to the verifier, not the gateway.
function proofFor(display, record) {
  try {
    const proof = display(record);
    if (proof === false || proof === null) return proof;
    if (!fields(proof, ['seal', 'seq', 'siblings']) || !Number.isSafeInteger(proof.seq) || proof.seq < 1
        || !Array.isArray(proof.siblings) || proof.siblings.length !== 53
        || !fields(proof.seal, ['body', 'signature']) || typeof proof.seal.signature !== 'string'
        || !fields(proof.seal.body, ['v', 'node', 'pair', 'stamp', 'key', 'tip', 'root', 'at', 'until'])
        || proof.seal.body.v !== 9 || proof.seal.body.pair !== record.body.pair) return null;
    const json = JSON.stringify(proof);
    return Buffer.byteLength(json) <= 6144 ? JSON.parse(json) : null;
  } catch {
    return null;
  }
}

function meshSearch(index, input, display, epoch) {
  const requested = object(input) && Object.hasOwn(input, 'display');
  if (requested && (!display || input.display !== 1)) fail('INVALID_INPUT');
  // Keep the query identity, cursor and ranking independent of proof availability.
  let query = input;
  if (requested) {
    const { display: _, ...original } = input;
    query = original;
  }
  const page = query?.mode === 'people'
    ? peopleSearch(index, query, anyPair, epoch)
    : searchIndex(index, query, record => candidate(record, anyPair));
  if (!requested) return page;
  return { ...page, proofs: page.records.map(record => proofFor(display, record)) };
}

function read(directory, { owner, id }, pair) {
  return checkedRead(directory.read({ owner, id }), { owner, id }, pair);
}

export function checkedRead({ status, record }, { owner, id }, pair, verify = verifyPost) {
  if (status === 'active' || status === 'withdrawn') {
    let body;
    try {
      body = verify(record);
    } catch {
      fail('UNAVAILABLE');
    }
    if (body.owner !== owner || body.id !== id || body.pair !== pair
        || body.action !== (status === 'active' ? 'publish' : 'withdraw')
        || (status === 'active' && body.expiresAt !== null && body.expiresAt <= Date.now())) {
      fail('UNAVAILABLE');
    }
  } else if (!['missing', 'expired', 'conflict'].includes(status) || record !== null) {
    fail('UNAVAILABLE');
  }
  return { status, record };
}

function validRoute(contact, info) {
  try {
    const route = checkRoute(contact);
    return route.sites.every(({ node, key }) => node === info.node
      ? key === info.mail?.key
      : node === info.peer);
  } catch {
    return false;
  }
}

function submit(directory, input, pair, wake, site) {
  if (!fields(input, ['body', 'signature']) || !object(input.body)
      || input.body.pair !== pair || typeof input.signature !== 'string') fail('INVALID_RECORD');
  if (input.body.action === 'publish' && input.body.contact !== false
      && !validRoute(input.body.contact, site?.info)) fail('INVALID_RECORD');
  function committed(receipt) {
    wake?.();
    const { status, owner, id, version } = receipt;
    if (owner !== input.body.owner || id !== input.body.id || version !== input.body.version
        || status !== (input.body.action === 'withdraw' ? 'withdrawn' : 'stored')) fail('UNAVAILABLE');
    return { status, owner, id, version, scope: 'local' };
  }

  function refused(error) {
    // Same-version forks have already committed their suspension at this point.
    if (error?.code === 'CONFLICT') wake?.();
    refuseAction(error);
  }

  // Preserve immediate results for ordinary directories. A guarded write
  // cannot wake a peer or acknowledge storage until the promise settles.
  let receipt;
  try {
    receipt = directory.submit(input);
  } catch (error) {
    return refused(error);
  }
  if (typeof receipt?.then === 'function') return Promise.resolve(receipt).then(committed).catch(refused);
  return committed(receipt);
}

// Single-process token buckets adapted from network/src/limits.mjs. A hint may
// select a budget, never change how a signature or action is validated.
export function bucket(rate, capacity = rate) {
  let last = performance.now();
  let remaining = capacity;
  return (cost = 1, reason, reserve = 0) => {
    const now = performance.now();
    remaining = Math.min(capacity, remaining + (now - last) * rate / 1000);
    last = now;
    if (remaining < cost + reserve) fail('CAPACITY', reason);
    remaining -= cost;
  };
}

function refuseAction(error) {
  if (error?.code === 'CAPACITY') fail('CAPACITY', limitOf(error) ?? 'backend');
  fail(directoryErrors.has(error?.code) ? error.code : 'UNAVAILABLE');
}

export function createActions(directory, pair, wake, mail, index, singleReadReserve = 0, merge, display) {
  if (!['search', 'read', 'submit'].every(key => typeof directory?.[key] === 'function')) {
    throw new TypeError('INVALID_DIRECTORY');
  }
  const reads = bucket(240);
  const meshReads = bucket(120);
  const publish = bucket(32, 64);
  const withdraw = bucket(32, 64);
  const chargeBatch = count => reads(count, 'read', singleReadReserve);

  async function mergedBatch(keys, res) {
    try {
      const values = await merge.enqueue(keys, res, chargeBatch);
      const items = keys.map((key, i) => ({ ...key, ...checkedRead(values[i], key, pair) }));
      return { items, scope: 'local' };
    } catch (error) {
      refuseAction(error);
    }
  }

  return function run(name, input, site, res) {
    try {
      let result;
      switch (name) {
        case 'describe':
          if (!fields(input, ['detail'])) fail('INVALID_INPUT');
          if (!Object.hasOwn(input, 'detail')) return site.description;
          if (input.detail !== 'full') fail('INVALID_INPUT');
          return site.fullDescription;
        case 'mail':
          if (!mail) fail('UNSUPPORTED');
          return mail(input, res);
        case 'portableSearch':
          meshReads(1, 'portableSearch');
          return site.portable.search(input);
        case 'meshSearch':
          if (!index) fail('UNSUPPORTED');
          meshReads(1, 'meshSearch');
          result = meshSearch(index, input, display, site.info.mesh.card.body.epoch);
          break;
        case 'search':
          reads(1, 'search');
          result = input?.mode === 'people'
            ? peopleSearch(directory, input, pair, site.info.people?.epoch)
            : search(directory, input, page => page.records.every(record =>
              record?.body?.pair === pair && record?.body?.portable === undefined));
          break;
        case 'portableRead':
        case 'read':
          reads(1, 'read');
          if (!validReadKey(input)) fail('INVALID_INPUT');
          markRead(res, 1);
          if (name === 'portableRead') return site.portable.read(input);
          result = read(directory, input, pair);
          break;
        case 'readBatch': {
          if (!pair || !site?.info.batchRead) fail('UNSUPPORTED');
          const keys = batchKeys(input);
          if (!keys) fail('INVALID_INPUT');
          if (merge) return mergedBatch(keys, res);
          // Even a one-key batch must leave the configured balance for ordinary reads.
          chargeBatch(keys.length);
          markRead(res, keys.length);
          result = { items: keys.map(key => ({ ...key, ...read(directory, key, pair) })) };
          break;
        }
        case 'portableSubmit':
        case 'submit':
          if (input?.body?.action === 'withdraw') withdraw(1, 'withdraw');
          else publish(1, 'publish');
          if (name === 'portableSubmit') return site.portable.submit(input);
          if (input?.body?.portable !== undefined) fail('INVALID_RECORD');
          return submit(directory, input, pair, wake, site);
        default:
          fail('INVALID_INPUT');
      }
      return { ...result, scope: 'local' };
    } catch (error) {
      refuseAction(error);
    }
  };
}
