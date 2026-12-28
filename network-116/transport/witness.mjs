// Fixed destinations, no redirects, proxy or body cache. The bounded decoder
// and localhost resolver follow the existing mesh/wire.mjs transport.
import { channel } from 'node:diagnostics_channel';
import http from 'node:http';
import https from 'node:https';
import { prepareWitnessRequest, parseWitnessResponse } from '../core/witness.mjs';

const maxBytes = 4096;
const maxActive = 64;
const options = {
  keepAlive: true, maxSockets: maxActive, maxTotalSockets: maxActive,
  maxFreeSockets: 4, timeout: 4000,
};
const direct = new http.Agent(options);
const secure = new https.Agent(options);
const diagnostics = channel('envoywork.witness');
const limits = { check: 2800, observe: 2200, head: 1900, refresh: 3500 };
const firstCheckMs = 1600;
const minRecoveryMs = 500;
const maxRecoveries = 8;
// Leave a small margin to destroy the socket and notify the host before its
// own absolute timer. A delayed event loop may still deliver a failure late.
const cleanupMs = 5;
const interrupted = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
let active = 0;
let recovering = 0;

function check(valid) {
  if (!valid) throw new Error();
}

function decode(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let members = 1; // JSON.parse visits the root in addition to each unique name.
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === ':') members++;
      if (c === '{') depth++;
      if (c === '}') depth--;
      // Root + three response fields + up to eight signed head fields.
      check(c !== '[' && depth <= 2 && members <= 12);
    }
  }
  const value = JSON.parse(text, (_key, item, context) => {
    members--;
    if (typeof item === 'number') check(Number.isSafeInteger(item) && context.source === String(item));
    return item;
  });
  check(members === 0); // Includes duplicate keys spelled with JSON escapes.
  return value;
}

async function receive(response) {
  try {
    const headers = response.headersDistinct;
    check(!headers.trailer);
    check(headers['cache-control']?.length === 1 && /^no-store$/i.test(headers['cache-control'][0]));
    check(headers['content-type']?.length === 1
      && /^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(headers['content-type'][0]));
    const encoding = headers['content-encoding'];
    check(!encoding || (encoding.length === 1 && /^identity$/i.test(encoding[0])));
    const size = Number(response.headers['content-length'] ?? maxBytes);
    check(Number.isSafeInteger(size) && size > 0 && size <= maxBytes);
    const buf = Buffer.allocUnsafe(size);
    let used = 0;
    for await (const chunk of response) {
      check(used + chunk.length <= size);
      chunk.copy(buf, used);
      used += chunk.length;
    }
    check(response.complete && !response.rawTrailers.length);
    return decode(buf.subarray(0, used));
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

// Each event describes just one attempt. Never pass a URL, a request,
// a socket or arbitrary exception text to a subscriber.
function sample(operation, attempt) {
  return {
    operation, attempt, reused: false, socketMs: null, connectMs: null, tlsMs: null,
    sentMs: null, firstByteMs: null, headersMs: null, status: null,
    outcome: 'invalid', retry: 'none',
  };
}

function report(event, start, began) {
  if (!diagnostics.hasSubscribers) return;
  const now = performance.now();
  diagnostics.publish(Object.freeze({ ...event, elapsedMs: now - start, totalMs: now - began }));
}

function failure(code) {
  if (interrupted.has(code) || code === 'ECONNREFUSED') return code;
  if (/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_|UNABLE_TO_|SELF_SIGNED_)/.test(code)) return 'tls';
  return /^HPE_/.test(code) ? 'protocol' : 'transport';
}

async function post(url, body, deadline, event, start) {
  const bytes = Buffer.from(JSON.stringify(body));
  check(bytes.length <= maxBytes);
  const tls = url.protocol === 'https:';
  const transport = tls ? https : http;
  const pool = tls ? secure : direct;
  // A recovery must never consume a second stale pooled socket. Also avoid
  // entering the agent queue if other origins have filled the pool with idle
  // sockets. Both cases keep their existing slot in the global active limit.
  const fresh = event.attempt === 2 || pool.totalSocketCount >= maxActive;
  const agent = fresh ? new transport.Agent({
    keepAlive: false, maxSockets: 1, maxTotalSockets: 1, maxCachedSessions: 0,
  }) : pool;
  const requestOptions = {
    method: 'POST', agent, rejectUnauthorized: true,
    lookup: url.hostname === 'localhost' ? localhost : undefined,
    maxHeaderSize: 8192,
    headers: {
      'Content-Type': 'application/json', 'Content-Length': bytes.length,
      Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store',
    },
  };
  let timer;
  let socket;
  const elapsed = () => performance.now() - start;
  const connected = () => { event.connectMs = elapsed(); };
  const secured = () => { event.tlsMs = elapsed(); };
  const firstByte = () => { event.firstByteMs = elapsed(); };
  event.outcome = 'transport';
  try {
    return await new Promise((resolve, reject) => {
      let done = false;
      let incoming;
      const req = transport.request(url, requestOptions, response => {
        if (done) return response.destroy();
        incoming = response;
        event.headersMs = elapsed();
        event.status = response.statusCode;
        if (response.statusCode !== 200) {
          response.destroy();
          return fail('http');
        }
        receive(response).then(value => {
          if (done) return;
          done = true;
          resolve(value);
        }, () => fail('protocol'));
      });

      function fail(reason) {
        if (done) return;
        done = true;
        event.outcome = reason;
        // Preserve the original failure even if destruction emits a reset.
        if (!incoming?.complete) req.destroy();
        reject(new Error());
      }

      req.maxHeadersCount = 0;
      req.on('error', error => fail(failure(error.code)));
      req.once('finish', () => { event.sentMs = elapsed(); });
      req.once('socket', assigned => {
        if (done) return;
        socket = assigned;
        event.socketMs = elapsed();
        event.reused = req.reusedSocket;
        // A partial response or even an informational status ends recovery
        // eligibility. Observe only the arrival time of decrypted HTTP bytes.
        socket.prependOnceListener('data', firstByte);
        if (!event.reused) {
          socket.once('connect', connected);
          if (tls) socket.once('secureConnect', secured);
        }
        if (performance.now() >= deadline) fail('timeout');
      });
      req.once('information', () => fail('protocol'));
      req.once('upgrade', (_response, upgraded) => {
        upgraded.destroy();
        fail('protocol');
      });
      const remaining = deadline - performance.now() - cleanupMs;
      if (remaining <= 0) return fail('timeout');
      timer = setTimeout(() => fail('timeout'), Math.ceil(remaining));
      req.end(bytes);
    });
  } finally {
    clearTimeout(timer);
    socket?.off('data', firstByte);
    socket?.off('connect', connected);
    socket?.off('secureConnect', secured);
    if (fresh) agent.destroy();
  }
}

function recovery(event, deadline) {
  if (event.operation !== 'check' || event.attempt !== 1
      || event.firstByteMs !== null || event.headersMs !== null
      || !(event.outcome === 'timeout' || interrupted.has(event.outcome))) return 'none';
  if (deadline - performance.now() < minRecoveryMs) return 'budget';
  if (active >= maxActive || recovering >= maxRecoveries) return 'capacity';
  return 'start';
}

async function attempt(url, body, deadline, event, start) {
  const response = await post(url, body, deadline, event, start);
  event.outcome = 'invalidResponse';
  const result = parseWitnessResponse(url.pathname, body, response);
  if (performance.now() >= deadline) {
    event.outcome = 'timeout';
    throw new Error();
  }
  event.outcome = result === null ? 'empty' : 'ok';
  return result;
}

async function call(operation, pin, subject, site, cutoff = Infinity) {
  const began = performance.now();
  let start = began;
  let event = sample(operation, 0);
  active++;
  try {
    if (active > maxActive) {
      event.outcome = 'capacity';
      throw new Error();
    }
    check(cutoff === Infinity || Number.isFinite(cutoff));
    const end = Math.min(cutoff, began + limits[operation]);
    const path = '/v7/' + operation;
    const { target, body } = prepareWitnessRequest(path, pin, subject, site);
    const url = new URL(path, target);
    if (performance.now() + cleanupMs >= end) {
      event.outcome = 'deadline';
      throw new Error();
    }

    event.attempt = 1;
    const firstEnd = operation === 'check' ? Math.min(end, began + firstCheckMs) : end;
    try {
      return await attempt(url, body, firstEnd, event, start);
    } catch {
      event.retry = recovery(event, end);
      if (event.retry !== 'start') throw new Error();
    }

    // Only the detached first request can supply a binding for the retry.
    // Never consult caller-owned input again after crossing an await.
    recovering++;
    try {
      report(event, start, began);
      start = performance.now();
      event = sample(operation, 2);
      if (end - start < minRecoveryMs) {
        event.outcome = 'deadline';
        throw new Error();
      }
      const { stamp, pair, owner, id } = body;
      const next = prepareWitnessRequest(path, { node: target, stamp }, { pair, owner, id });
      check(next.body.nonce !== body.nonce);
      return await attempt(url, next.body, end, event, start);
    } finally {
      recovering--;
    }
  } catch {
    throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
  } finally {
    active--;
    report(event, start, began);
  }
}

export async function observeWitness(pin, head) {
  return call('observe', pin, head);
}

export async function readWitness(pin, key, deadline = Infinity) {
  return call('check', pin, key, undefined, deadline);
}

export async function refreshWitness(pin, key) {
  return call('refresh', pin, key);
}

export async function readGuarded(site, pin, key) {
  return call('head', pin, key, site);
}
