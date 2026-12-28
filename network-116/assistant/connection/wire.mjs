import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';

const refusals = new Map([
  ['INVALID_INPUT', 400], ['INVALID_RECORD', 400], ['UNSUPPORTED_VERSION', 400],
  ['FORBIDDEN', 403], ['UNSUPPORTED', 404], ['NOT_ACCEPTABLE', 406],
  ['CONFLICT', 409], ['TOO_LARGE', 413], ['UNSUPPORTED_MEDIA', 415],
  ['CAPACITY', 429], ['UNAVAILABLE', 503],
]);

const metadataBytes = 256 * 1024;
const maxActive = 32;
const maxIdleMs = 2500;
let inFlight = 0;
let idle = 0;

export class Failure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function check(condition, code = 'UNAVAILABLE') {
  if (!condition) throw new Failure(code);
}

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function exact(value, keys) {
  return object(value) && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

// JSON.parse alone loses duplicate keys. Count object members outside strings
// before parsing, then compare with the surviving members, including escaped keys.
export function decode(text) {
  let members = 1; // JSON.parse also visits the implicit root.
  let depth = 0;
  let separators = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted) {
      if (char === ':') members++;
      if (char === ',') separators++;
      if (char === '[' || char === '{') depth++;
      if (char === ']' || char === '}') depth--;
      check(depth <= 24 && members + separators <= 8192);
    }
  }
  const result = JSON.parse(text, function (_key, value, context) {
    if (!Array.isArray(this)) members--;
    if (typeof value === 'number') check(Number.isSafeInteger(value) && context.source === String(value));
    return value;
  });
  check(members === 0 && object(result));
  return result;
}

export function refusal(value, status) {
  check(exact(value, ['error']) && refusals.has(value.error));
  if (status !== undefined) {
    check(refusals.get(value.error) === status || (value.error === 'UNSUPPORTED' && status === 405));
  }
  throw new Failure(value.error);
}

async function receive(res, maxBytes, format) {
  const socket = res.socket;
  try {
    const status = res.statusCode;
    const headers = res.headersDistinct;
    check(!headers['mcp-session-id'] && !headers.trailer);
    check(!headers['content-encoding'] || res.headers['content-encoding'].toLowerCase() === 'identity');
    check(status === (format === 'empty' ? 202 : 200) || (status >= 400 && status < 600));
    const limit = status >= 400 ? 4096 : maxBytes;
    check(Number(res.headers['content-length'] ?? 0) <= limit);
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      check(size <= limit);
      chunks.push(chunk);
    }
    check(res.complete && !res.rawTrailers.length);
    if (status === 202) return;
    const markdown = status === 200 && format === 'guide';
    const media = headers['content-type'];
    check(media?.length === 1);
    const [type, ...params] = media[0].toLowerCase().split(';').map(item => item.trim());
    check(markdown ? ['text/markdown', 'text/plain'].includes(type) : type === 'application/json');
    check(params.length === 0 || (params.length === 1 && /^charset=(?:utf-8|"utf-8")$/.test(params[0])));
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    if (status >= 400) refusal(decode(text), status);
    return markdown ? text : decode(text);
  } catch (error) {
    // Never lend a half-read or rejected response's socket to a later action.
    socket.destroy();
    throw error;
  }
}

// Plain HTTP to localhost stays on loopback even with a custom system resolver.
function localLookup(_host, options, done) {
  const v4 = { address: '127.0.0.1', family: 4 };
  const v6 = { address: '::1', family: 6 };
  if (options.all) return done(null, [v4, v6]);
  const value = options.family === 6 ? v6 : v4;
  done(null, value.address, value.family);
}

// One pool per opening, including a new one on manifest renewal. The one
// idle socket is private to this channel. Parallel calls need no agent queue:
// the process admission limit applies before requesting a socket.
export function createExchange(node) {
  const transport = node.startsWith('https:') ? https : http;
  const agent = new transport.Agent({
    keepAlive: true, maxFreeSockets: 1, maxCachedSessions: 0,
    timeout: 5000, agentKeepAliveTimeoutBuffer: 1000,
  });
  let spare;
  agent.on('free', socket => {
    if (socket.destroyed) return;
    if (idle >= maxActive || spare) return socket.destroy();
    const ms = Math.min(maxIdleMs, socket.timeout || maxIdleMs);
    const until = performance.now() + ms;
    const timer = setTimeout(() => socket.destroy(), ms).unref();
    function release() {
      clearTimeout(timer);
      socket.off('close', release);
      spare = undefined;
      idle--;
    }
    idle++;
    spare = { socket, until, release };
    socket.once('close', release);
  });

  function take() {
    if (spare) {
      const { socket, until, release } = spare;
      release();
      if (performance.now() >= until || !socket.readable || !socket.writable
          || socket.readableEnded || socket.writableEnded || socket.readableLength) socket.destroy();
    }
    return agent;
  }
  return (path, budget, options) => exchange(transport, node, path, budget, take, options);
}

// No shared cookie jar, ambient proxy agent, redirect handling or retry on disconnect.
async function exchange(transport, node, path, budget, take, {
  data, version, format, maxBytes = metadataBytes, reuse = data === undefined,
} = {}) {
  check(inFlight < maxActive, 'CAPACITY');
  inFlight++;
  try {
    const { signal } = budget;
    const headers = {
      Accept: format === 'guide' ? 'text/markdown, text/plain' : 'application/json',
      'Cache-Control': 'no-store, no-cache',
    };
    if (path === '/mcp') headers.Accept += ', text/event-stream';
    if (version) headers['MCP-Protocol-Version'] = version;
    let body;
    if (data !== undefined) {
      body = Buffer.from(JSON.stringify(data));
      check(body.length <= 65536, 'TOO_LARGE');
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = body.length;
    }
    // Give an already arriving FIN a chance to run before reusing a stream.
    // After dispatch even a reset on a reused socket is a final failure.
    if (reuse && idle) await nextTurn(undefined, { signal });
    // Timer callbacks can lag behind socket events. Check the monotonic
    // deadline again after yielding for reuse, and after reading the body.
    check(!signal.aborted && performance.now() < budget.end);
    const options = {
      method: body ? 'POST' : 'GET', headers, signal, agent: reuse ? take() : false,
      maxHeaderSize: 16384, rejectUnauthorized: true,
    };
    if (transport === http) options.lookup = localLookup;
    const reply = await new Promise((resolve, reject) => {
      const req = transport.request(node + path, options, res => {
        receive(res, maxBytes, format).then(resolve, reject);
      });
      req.maxHeadersCount = 0; // Size is bounded above. Never silently drop duplicate headers.
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Failure('UNAVAILABLE'));
      });
      req.on('error', reject);
      req.end(body);
    });
    check(!signal.aborted && performance.now() < budget.end);
    return reply;
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure('UNAVAILABLE');
  } finally {
    inFlight--;
  }
}
