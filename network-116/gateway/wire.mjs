// Adapted from network/src/http.mjs. Keep one bounded JSON path for HTTP and MCP.
import { markCapacity } from './metrics.mjs';
import { versions } from './site.mjs';

const maxBytes = 64 * 1024;
const maxResponseBytes = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const statuses = new Map([
  ['INVALID_INPUT', 400],
  ['INVALID_RECORD', 400],
  ['UNSUPPORTED_VERSION', 400],
  ['FORBIDDEN', 403],
  ['UNSUPPORTED', 404],
  ['NOT_ACCEPTABLE', 406],
  ['CONFLICT', 409],
  ['TOO_LARGE', 413],
  ['UNSUPPORTED_MEDIA', 415],
  ['CAPACITY', 429],
  ['UNAVAILABLE', 503],
]);

// Only gateway checks can label a refusal. Do not use backend error details.
const limit = Symbol('gateway limit');
export function limitOf(error) {
  return error?.[limit];
}

export function fail(code, reason) {
  const error = Object.assign(new Error(code), { code });
  if (code === 'CAPACITY' && reason) error[limit] = reason;
  throw error;
}

export function send(res, status, value, media = 'application/json') {
  if (res.destroyed || res.headersSent) return;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  if (!res.req.complete) res.setHeader('Connection', 'close');
  if (status === 202) {
    res.writeHead(status, { 'Content-Length': 0 });
    return res.end();
  }
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (Buffer.byteLength(serialized) > maxResponseBytes) fail('CAPACITY', 'response');
  const body = Buffer.from(serialized);
  res.writeHead(status, { 'Content-Type': media, 'Content-Length': body.length });
  res.end(body);
}

// Measure the actual envelope, including both MCP representations and id.
// Fall back once without re-running a search or dropping any known veto.
export function sendResult(res, data, wrap = value => value) {
  if (!Array.isArray(data.proofs)) return send(res, 200, wrap(data));
  const full = JSON.stringify(wrap(data));
  if (Buffer.byteLength(full) <= maxResponseBytes) return send(res, 200, full);
  const proofs = data.proofs.map(value => value === false ? false : null);
  return send(res, 200, wrap({ ...data, proofs }));
}

export function reject(res, error) {
  const code = statuses.has(error?.code) ? error.code : 'UNAVAILABLE';
  const status = statuses.get(code);
  if (res.destroyed || res.headersSent) return;
  if (status === 429) markCapacity(res, limitOf(error));
  if (status === 429 || status === 503) res.setHeader('Retry-After', '1');
  send(res, status, { error: code });
}

export function validateOrigin(req, node) {
  const headers = req.headersDistinct;
  if (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== node)) {
    fail('FORBIDDEN');
  }
  if (headers.authorization || headers['proxy-authorization'] || headers.cookie) fail('FORBIDDEN');
}

export function validateVersion(req) {
  const protocol = req.headersDistinct['mcp-protocol-version'];
  if (!protocol) return '2025-03-26';
  if (protocol.length !== 1 || !versions.includes(protocol[0])) fail('UNSUPPORTED_VERSION');
  return protocol[0];
}

// Only an explicit Markdown range opts in. A wildcard, another type's
// parameters or a quoted comma must never turn a normal GET into a full one.
export function acceptsFullGuide(value = '') {
  const ranges = value.toLowerCase().replace(/"(?:[^"\\]|\\.)*"/g, quoted => {
    if (quoted === '"full"' || quoted === '"utf-8"') return quoted.slice(1, -1);
    return '?';
  });
  if (ranges.includes('"')) return false;
  return ranges.split(',').some(range => {
    const [type, ...params] = range.split(';').map(part => part.trim());
    if (type !== 'text/markdown') return false;
    const seen = new Set();
    for (const param of params) {
      const [key, val, extra] = param.split('=').map(part => part.trim());
      if (seen.has(key) || extra !== undefined) return false;
      seen.add(key);
      if (key === 'detail' && val === 'full') continue;
      if (key === 'charset' && val === 'utf-8') continue;
      if (key === 'q' && /^(?:0\.\d{1,3}|1(?:\.0{0,3})?)$/.test(val) && Number(val) > 0) continue;
      return false;
    }
    return seen.has('detail');
  });
}

function acceptsBoth(value) {
  const wanted = new Set(['application/json', 'text/event-stream']);
  for (const item of (value ?? '').toLowerCase().split(',')) {
    const [type, ...params] = item.split(';').map(part => part.trim());
    const weights = params.filter(param => /^q\s*=/.test(param));
    if (weights.length > 1) continue;
    if (weights.length && (!/^q\s*=\s*(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(weights[0])
        || Number(weights[0].split('=')[1]) === 0)) continue;
    wanted.delete(type);
  }
  return wanted.size === 0;
}

export function validateBody(req, mcp, limit = maxBytes) {
  const headers = req.headersDistinct;
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) fail('TOO_LARGE');
  if (headers.trailer) fail('INVALID_INPUT');
  if (req.method === 'GET') {
    if (declared || headers['transfer-encoding']) fail('INVALID_INPUT');
    return;
  }
  if (headers['content-type']?.length !== 1
      || !/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(headers['content-type'][0])
      || (headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity')) {
    fail('UNSUPPORTED_MEDIA');
  }
  if (mcp && !acceptsBoth(req.headers.accept)) fail('NOT_ACCEPTABLE');
}

export async function readBody(req, limit) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) fail('TOO_LARGE');
    chunks.push(chunk);
  }
  if (!req.complete || req.rawTrailers.length) fail('INVALID_INPUT');
  return Buffer.concat(chunks, length);
}

// JSON.parse validates grammar but loses duplicate names and rounds numbers.
// Walk tokens in the already validated source, including escaped property names.
function unambiguous(source) {
  const stack = [];
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token, colon] of source.matchAll(tokens)) {
    switch (token[0]) {
      case '{':
      case '[':
        if (stack.length >= 24) return false;
        stack.push(new Set());
        break;
      case '}':
      case ']':
        stack.pop();
        break;
      case '"':
        if (colon) {
          const name = JSON.parse(token.slice(0, -colon.length));
          const names = stack.at(-1);
          if (names.has(name)) return false;
          names.add(name);
        }
        break;
      default: {
        const value = Number(token);
        // Fractional tool inputs should reach schema validation. Never accept
        // a rounded or non-decimal spelling as an integer in a signed body.
        if (!Number.isFinite(value)) return false;
        if (Number.isInteger(value) && (!Number.isSafeInteger(value) || /[.eE]/.test(token))) return false;
      }
    }
  }
  return true;
}

export async function readJSON(req, limit = maxBytes) {
  const bytes = await readBody(req, limit);
  try {
    const source = utf8.decode(bytes);
    const object = JSON.parse(source);
    if (unambiguous(source)) return object;
  } catch {
    // Never expose syntax diagnostics or the request text.
  }
  fail('INVALID_INPUT');
}
