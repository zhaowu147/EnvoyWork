// A feed step is exactly one request to the operator's fixed origin.
// Strict decoding and loopback lookup follow transport/witness.mjs, without
// sharing its agents, timeouts, recovery policy or request budget.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { verifyDisplay } from '../core/display.mjs';
import { parseFeedRequest, verifyFeed } from '../core/feed.mjs';
import { copyFields, isOwner, origin } from '../core/wire.mjs';

const maxBody = 65_536;
const maxActive = 8;
const options = {
  keepAlive: true, maxSockets: maxActive, maxTotalSockets: maxActive, maxFreeSockets: 1,
  timeout: 4000, agentKeepAliveTimeoutBuffer: 1000,
};
const direct = new http.Agent(options);
const secure = new https.Agent(options);
let active = 0;

class FeedFailure extends Error {
  constructor(code = 'UNAVAILABLE') {
    super(code);
    this.code = code;
  }
}

// Private to the operator's v9 subscription. Keep wire errors and error codes
// unchanged. An invalid page or an HTTP refusal is never a lost connection.
export class FeedInterruption extends FeedFailure {}
const networkErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'EAI_AGAIN', 'ENOTFOUND',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function check(valid) {
  if (!valid) throw new FeedFailure();
}

function prepare(pin, cursor, deadline) {
  try {
    const fixed = copyFields(pin, ['node', 'pair', 'stamp', 'key']);
    const position = copyFields(cursor, ['mode', 'after', 'base']);
    check(origin(fixed.node) && isOwner(fixed.key));
    check(deadline === Infinity || Number.isFinite(deadline));
    const nonce = randomBytes(16).toString('base64url');
    const sent = parseFeedRequest({ pair: fixed.pair, stamp: fixed.stamp, nonce, ...position });
    return { fixed, sent };
  } catch {
    throw new FeedFailure('INVALID_INPUT');
  }
}

function decode(bytes, display) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // V9 wraps the intact v8 page and an optional two-field seal with a
  // nine-field body. Count even members JSON.parse would silently overwrite.
  const maxDepth = display ? 5 : 4;
  const maxMembers = 1 + 2 + 16 + 32 * 5 + (display ? 2 + 2 + 9 : 0);
  const maxCommas = 1 + 15 + 31 + 32 * 4 + (display ? 1 + 1 + 8 : 0);
  let members = 1;
  let commas = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === ':') members++;
      if (c === ',') commas++;
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      check(depth <= maxDepth && members <= maxMembers && commas <= maxCommas);
    }
  }
  const value = JSON.parse(raw, function (_key, item, context) {
    if (!Array.isArray(this)) members--;
    if (typeof item === 'number') check(Number.isSafeInteger(item) && context.source === String(item));
    return item;
  });
  check(members === 0);
  return value;
}

async function receive(response, display) {
  try {
    if (response.statusCode === 409) throw new FeedFailure('CONFLICT');
    if (response.statusCode === 429) throw new FeedFailure('CAPACITY');
    const headers = response.headersDistinct;
    check(response.statusCode === 200 && !headers.trailer);
    check(headers['cache-control']?.length === 1 && /^no-store$/i.test(headers['cache-control'][0]));
    check(headers['content-type']?.length === 1
      && /^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(headers['content-type'][0]));
    const encoding = headers['content-encoding'];
    check(!encoding || (encoding.length === 1 && /^identity$/i.test(encoding[0])));
    const transfer = headers['transfer-encoding'];
    check(!transfer || (transfer.length === 1 && /^chunked$/i.test(transfer[0])));
    const size = Number(response.headers['content-length'] ?? maxBody);
    check(Number.isSafeInteger(size) && size > 0 && size <= maxBody);
    const buffer = Buffer.allocUnsafe(size);
    let used = 0;
    for await (const chunk of response) {
      check(used + chunk.length <= size);
      chunk.copy(buffer, used);
      used += chunk.length;
    }
    check(response.complete && !response.rawTrailers.length);
    return decode(buffer.subarray(0, used), display);
  } finally {
    if (!response.complete || !response.readableEnded) response.destroy();
  }
}

function localhost(_host, opts, done) {
  const v4 = { address: '127.0.0.1', family: 4 };
  const v6 = { address: '::1', family: 6 };
  if (opts.all) return done(null, [v4, v6]);
  const chosen = opts.family === 6 ? v6 : v4;
  done(null, chosen.address, chosen.family);
}

async function post(node, sent, end, display) {
  const url = new URL(display ? '/v9/feed' : '/v8/feed', node);
  const tls = url.protocol === 'https:';
  const transport = tls ? https : http;
  const pool = tls ? secure : direct;
  const data = Buffer.from(JSON.stringify(sent), 'utf8');
  check(data.length <= 4096 && performance.now() < end);
  // Idle sockets for unrelated feeds must not put this request in an agent
  // queue beyond its deadline. This one-off still counts toward maxActive.
  const agent = pool.totalSocketCount < maxActive ? pool
    : new transport.Agent({ keepAlive: false, maxTotalSockets: 1, maxCachedSessions: 0 });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const req = transport.request(url, {
        agent, method: 'POST', maxHeaderSize: 8192, rejectUnauthorized: true,
        lookup: url.hostname === 'localhost' ? localhost : undefined,
        headers: {
          'Content-Type': 'application/json', 'Content-Length': data.length,
          Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store',
        },
      }, response => receive(response, display).then(resolve, failed));
      req.maxHeadersCount = 0;
      function failed(error) {
        reject(display && networkErrors.has(error.code) ? new FeedInterruption() : error);
      }
      const stop = (expired = false) => {
        reject(display && expired ? new FeedInterruption() : new FeedFailure());
        req.destroy();
      };
      req.on('error', error => {
        // A socket destroyed before headers may report no system error code.
        if (display && !error.code && req.socket?.destroyed) reject(new FeedInterruption());
        else failed(error);
      });
      req.once('information', () => stop());
      req.once('upgrade', (_response, socket) => {
        socket.destroy();
        stop();
      });
      req.once('socket', () => {
        if (performance.now() >= end) stop(true);
      });
      const remaining = end - performance.now();
      if (remaining <= 0) return stop(true);
      timer = setTimeout(() => stop(true), Math.max(1, Math.floor(remaining)));
      req.end(data);
    });
  } finally {
    clearTimeout(timer);
    if (agent !== pool) agent.destroy();
  }
}

function verifyEnvelope(fixed, sent, response, now) {
  const { page: signed, seal } = copyFields(response, ['page', 'seal']);
  const page = verifyFeed(fixed, sent, signed, now);
  if (page.mode !== 'delta' || page.reset || page.more) {
    check(seal === null);
    return { page, seal: null };
  }
  const body = verifyDisplay(fixed, seal, now);
  check(body.tip === page.tip && body.at === page.at);
  return { page, seal: { body, signature: seal.signature } };
}

async function read(pin, cursor, deadline, display) {
  const start = performance.now();
  const wall = Date.now();
  if (active >= maxActive) throw new FeedFailure('CAPACITY');
  active++;
  try {
    const { fixed, sent } = prepare(pin, cursor, deadline);
    const end = Math.min(start + 5000, deadline);
    const response = await post(fixed.node, sent, end, display);
    const now = Date.now();
    check(now >= wall && performance.now() < end);
    const result = display ? verifyEnvelope(fixed, sent, response, now)
      : verifyFeed(fixed, sent, response, now);
    const finished = Date.now();
    const page = display ? result.page : result;
    check(performance.now() < end && finished >= now && finished < page.until);
    return result;
  } catch (error) {
    if (error instanceof FeedFailure) throw error;
    throw new FeedFailure();
  } finally {
    active--;
  }
}

export function readFeed(pin, cursor, deadline = Infinity) {
  return read(pin, cursor, deadline, false);
}

export function readDisplayFeed(pin, cursor, deadline = Infinity) {
  return read(pin, cursor, deadline, true);
}
