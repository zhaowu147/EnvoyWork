// G1 extends the existing pair read. It has no independent route, signing
// domain or read budget. Both transports use these same key constraints.
import { isId, isOwner } from '../core/index.mjs';

export const batchInfo = Object.freeze({ version: 1, max: 5 });

export const readSchema = {
  type: 'object',
  properties: {
    owner: { type: 'string', pattern: '^ew1:[A-Za-z0-9_-]{43}$' },
    id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
  },
  required: ['owner', 'id'],
  additionalProperties: false,
};

export const batchTool = {
  name: 'readBatch',
  description: 'Read 1–5 distinct keys in order if both original nodes support batchRead. '
    + 'Verify both copies. Never send terms, switch groups or replay failed batches.',
  inputSchema: {
    type: 'object',
    properties: {
      keys: {
        type: 'array', minItems: 1, maxItems: batchInfo.max, uniqueItems: true, items: readSchema,
      },
    },
    required: ['keys'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validReadKey(key) {
  return object(key) && Object.keys(key).length === 2
    && Object.hasOwn(key, 'owner') && isOwner(key.owner)
    && Object.hasOwn(key, 'id') && isId(key.id);
}

export function batchKeys(input) {
  if (!object(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'keys')) return null;
  const { keys } = input;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > batchInfo.max) return null;
  const seen = new Set();
  for (const key of keys) {
    if (!validReadKey(key)) return null;
    const name = key.owner + '/' + key.id;
    if (seen.has(name)) return null;
    seen.add(name);
  }
  return keys;
}
