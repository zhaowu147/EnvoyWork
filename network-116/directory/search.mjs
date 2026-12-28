// Text normalization, padded FTS5 trigrams and short-lived sealed cursors
// adapt network/src/catalog-query.mjs. The bounds and ordering are local to 116.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { parsePeople } from '../core/people.mjs';
import { refuse } from './storage.mjs';

const scanLimit = 512;
const lifetime = 15 * 60 * 1000;
const padding = '\u0001';

export function input(condition) {
  if (!condition) refuse('INVALID_INPUT');
}

export function fields(value, allowed) {
  input(value && typeof value === 'object' && !types.isProxy(value));
  const prototype = Object.getPrototypeOf(value);
  input(prototype === Object.prototype || prototype === null);
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    input(allowed.includes(key) && property.enumerable && Object.hasOwn(property, 'value'));
  }
}

function normalize(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

function searchable(body) {
  return [body.text, ...body.keywords].map(normalize);
}

// FTS cannot index NUL. Collapse it onto the padding character in the
// candidate index only. Any collisions are resolved on the original fields.
function characters(value) {
  return [...value.replaceAll('\0', padding)];
}

export function grams(body) {
  return searchable(body).map(field => padding + characters(field).join(padding) + padding).join('');
}

export function candidates(terms) {
  const tokens = new Set();
  for (const term of terms) {
    const chars = characters(term);
    if (chars.length === 1) {
      tokens.add(padding + chars[0] + padding);
      continue;
    }
    for (const ratio of [0, 1, 0.5, 0.25, 0.75]) {
      const pos = Math.floor((chars.length - 2) * ratio);
      tokens.add(chars[pos] + padding + chars[pos + 1]);
    }
  }
  return [...tokens].map(token => '"' + token.replaceAll('"', '""') + '"').join(' AND ');
}

export function parseSearch(query) {
  // Inspect only own data properties. Neither mode may trigger a getter or
  // let an unrecognised request fall back to a less restrictive protocol.
  if (query && typeof query === 'object' && !types.isProxy(query)
      && Object.getOwnPropertyDescriptor(query, 'mode')?.value === 'people') {
    try {
      return parsePeople(query);
    } catch (error) {
      if (error?.code === 'INVALID_INPUT') refuse('INVALID_INPUT');
      throw error;
    }
  }
  fields(query, ['terms', 'limit', 'cursor']);
  input(Object.hasOwn(query, 'terms'));
  const { terms } = query;
  input(!types.isProxy(terms) && Array.isArray(terms) && Object.getPrototypeOf(terms) === Array.prototype);
  input(terms.length > 0 && terms.length <= 8 && Reflect.ownKeys(terms).length === terms.length + 1);
  const unique = new Set();
  for (let i = 0; i < terms.length; i++) {
    const field = Object.getOwnPropertyDescriptor(terms, i);
    const term = field?.value;
    input(field?.enumerable && typeof term === 'string' && term.length <= 96
      && term.isWellFormed() && term.trim() && !term.includes('\0') && Buffer.byteLength(term) <= 96);
    unique.add(normalize(term.trim()));
  }
  const limit = Object.hasOwn(query, 'limit') ? query.limit : 20;
  input(Number.isInteger(limit) && limit >= 1 && limit <= 50);
  const cursor = Object.hasOwn(query, 'cursor') ? query.cursor : null;
  if (Object.hasOwn(query, 'cursor')) input(typeof cursor === 'string' && cursor.length === 70);
  return { terms: [...unique].sort(), limit, cursor };
}

// No user text or session table. A per-open key binds the cursor to this
// directory instance. Preserve the original batch's age through every page.
function seal(key, context, batch, after) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(context);
  const bytes = Buffer.alloc(24);
  bytes.writeBigUInt64BE(BigInt(after));
  bytes.writeBigUInt64BE(BigInt(batch.revision), 8);
  bytes.writeBigUInt64BE(BigInt(batch.issued), 16);
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function unseal(key, context, cursor, now) {
  const bytes = Buffer.from(cursor, 'base64url');
  input(bytes.length === 52 && bytes.toString('base64url') === cursor);
  const reader = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  reader.setAAD(context);
  reader.setAuthTag(bytes.subarray(36));
  let data;
  try {
    data = Buffer.concat([reader.update(bytes.subarray(12, 36)), reader.final()]);
  } catch {
    refuse('INVALID_INPUT');
  }
  const issued = Number(data.readBigUInt64BE(16));
  input(issued <= now && now - issued < lifetime);
  return { issued, after: Number(data.readBigUInt64BE()), revision: Number(data.readBigUInt64BE(8)) };
}

// Drive the seek from FTS. Never sort all matches, OFFSET into the result
// set, or cap the final hits while walking unbounded false positives.
const searchSql = `SELECT e.* FROM hits
  CROSS JOIN entries e ON e.slot=hits.rowid
  WHERE hits MATCH ? AND hits.rowid>?
  ORDER BY hits.rowid LIMIT ?`;

export function searchPage(sql, key, query, now, revision, checkedRecord) {
  const { terms, limit, cursor } = query;
  const context = Buffer.from(JSON.stringify(terms));
  const batch = cursor === null
    ? { issued: now, revision, after: 0 }
    : unseal(key, context, cursor, now);
  const rows = sql(searchSql).iterate(candidates(terms), batch.after, scanLimit + 1);
  const records = [];
  let after = batch.after;
  let scanned = 0;
  for (const row of rows) {
    if (++scanned > scanLimit) return { records, cursor: seal(key, context, batch, after) };
    if (row.state === 'active' && row.revision <= batch.revision
        && (row.deadline === null || row.deadline > now)) {
      const record = JSON.parse(row.payload);
      const values = searchable(record.body);
      if (terms.every(term => values.some(value => value.includes(term)))) {
        // Leave the lookahead hit for the next page.
        if (records.length === limit) return { records, cursor: seal(key, context, batch, after) };
        records.push(checkedRecord(row, record));
      }
    }
    after = row.slot;
  }
  return { records, cursor: null };
}
