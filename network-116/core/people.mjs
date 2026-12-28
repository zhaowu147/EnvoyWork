// Shared search contract. No directory state, network calls or query logging.
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { isOwner, POST_SCHEMA } from './index.mjs';

const maxGroups = 8;
const maxTerms = 4;
const maxBytes = 96;
const maxLimit = 20;
const maxCursor = 256;

// Sixteen bytes encode to 21 full sextets and two bits in the final character.
const segment = '[A-Za-z0-9_-]{21}[AQgw]';
const epochPattern = new RegExp('^' + segment + '$');
const requestPattern = new RegExp('^' + segment + '\\.[0-9]{13}\\.' + segment + '$');
const cursorPattern = /^[^\u0000-\u001f\u007f-\u009f]+$/;

function check(ok) {
  if (!ok) throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
}

export function newPeopleRequest(epoch) {
  check(typeof epoch === 'string' && epochPattern.test(epoch));
  const time = String(Date.now()).padStart(13, '0');
  check(/^[0-9]{13}$/.test(time));
  return epoch + '.' + time + '.' + randomBytes(16).toString('base64url');
}

function groupsSchema(minItems) {
  return {
    type: 'array', minItems, maxItems: maxGroups,
    items: {
      type: 'array', minItems: 1, maxItems: maxTerms,
      items: {
        type: 'string', minLength: 1, maxLength: maxBytes, pattern: '\\S',
        not: { pattern: '\\u0000' },
        description: 'Nonblank literal term, at most 96 UTF-8 bytes. Each term belongs to one group.',
      },
    },
  };
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const peopleSchema = freeze({
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'requestId', 'must'],
  properties: {
    mode: { type: 'string', const: 'people' },
    requestId: { type: 'string', pattern: requestPattern.source },
    must: groupsSchema(1),
    prefer: groupsSchema(0),
    limit: { type: 'integer', minimum: 1, maximum: maxLimit, default: maxLimit },
    cursor: { type: 'string', minLength: 1, maxLength: maxCursor, pattern: cursorPattern.source },
    owner: POST_SCHEMA.properties.body.oneOf[0].properties.owner,
  },
});

function data(value, key) {
  const field = Object.getOwnPropertyDescriptor(value, key);
  check(field?.enumerable && Object.hasOwn(field, 'value'));
  return field.value;
}

function requestFields(input) {
  check(input && typeof input === 'object' && !types.isProxy(input));
  const prototype = Object.getPrototypeOf(input);
  check(prototype === Object.prototype || prototype === null);
  const fields = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    check(Object.hasOwn(peopleSchema.properties, key));
    fields[key] = data(input, key);
  }
  return fields;
}

function array(input, min, max) {
  check(!types.isProxy(input) && Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype);
  check(input.length >= min && input.length <= max && Reflect.ownKeys(input).length === input.length + 1);
}

// Same literal normalization as post search. Never modify the signed original.
function normalize(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

function term(value) {
  check(typeof value === 'string' && value.length <= maxBytes && value.isWellFormed()
    && !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= maxBytes);
  const trimmed = value.trim();
  check(trimmed.length > 0);
  return normalize(trimmed);
}

function groups(input, min) {
  array(input, min, maxGroups);
  const unique = new Map();
  for (let i = 0; i < input.length; i++) {
    const group = data(input, i);
    array(group, 1, maxTerms);
    const words = new Set();
    for (let j = 0; j < group.length; j++) words.add(term(data(group, j)));
    const sorted = [...words].sort();
    unique.set(JSON.stringify(sorted), sorted);
  }
  return unique;
}

function ordered(groups, used) {
  const result = [];
  // Sort serialized keys, not locale-dependent display text or joined terms.
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key);
    for (const word of group) {
      check(!used.has(word));
      used.add(word);
    }
    result.push(group);
  }
  return result;
}

export function parsePeople(input) {
  const fields = requestFields(input);
  const { mode, requestId } = fields;
  check(mode === 'people' && typeof requestId === 'string' && requestPattern.test(requestId));
  const limit = Object.hasOwn(fields, 'limit') ? fields.limit : maxLimit;
  check(Number.isInteger(limit) && limit >= 1 && limit <= maxLimit);
  if (Object.hasOwn(fields, 'owner')) check(isOwner(fields.owner));
  if (Object.hasOwn(fields, 'cursor')) {
    const { cursor } = fields;
    check(typeof cursor === 'string' && cursor.length <= 2 * maxCursor && cursor.isWellFormed()
      && cursorPattern.test(cursor) && [...cursor].length <= maxCursor);
  }
  const must = groups(fields.must, 1);
  const prefer = Object.hasOwn(fields, 'prefer') ? groups(fields.prefer, 0) : new Map();
  for (const key of must.keys()) prefer.delete(key);
  const used = new Set();
  return {
    mode, requestId, must: ordered(must, used), prefer: ordered(prefer, used),
    limit, cursor: fields.cursor ?? null, owner: fields.owner ?? null,
  };
}

function evidence(groups, text, keywords, textHits, keywordHits, required) {
  for (let i = 0; i < groups.length; i++) {
    let inText = false;
    let inKeywords = false;
    for (const word of groups[i]) {
      inText ||= text.includes(word);
      inKeywords ||= keywords.some(keyword => keyword.includes(word));
      if (inText && inKeywords) break;
    }
    if (required && !inText && !inKeywords) return false;
    if (inText) textHits.push(i);
    if (inKeywords) keywordHits.push(i);
  }
  return true;
}

// Callers supply a verified publish body and an already parsed query. This hot
// path does not re-check signatures, time, rotation state or inferred intent.
export function peopleMatch(body, query) {
  check(typeof body?.text === 'string' && Array.isArray(body.keywords));
  check(Array.isArray(query?.must) && Array.isArray(query.prefer));
  if (query.owner !== null && query.owner !== body.owner) return null;
  const text = normalize(body.text);
  const keywords = body.keywords.map(normalize);
  const mustText = [];
  const mustKeywords = [];
  if (!evidence(query.must, text, keywords, mustText, mustKeywords, true)) return null;
  const preferText = [];
  const preferKeywords = [];
  evidence(query.prefer, text, keywords, preferText, preferKeywords, false);
  // One preferred group in the text outranks every possible required-only tie.
  const rank = preferText.length * (maxGroups + 1) + mustText.length;
  return { rank, mustText, mustKeywords, preferText, preferKeywords };
}
