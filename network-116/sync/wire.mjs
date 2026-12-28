// Adapt the strict JSON checks and direct HTTP transport from
// assistant/connection/wire.mjs. The service has no assistant dependency.
import http from 'node:http';
import https from 'node:https';

function check(valid) {
  if (!valid) throw new Error('INVALID_BATCH');
}

function decode(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let members = 1; // JSON.parse visits the implicit root as well.
  let quoted = false;
  let depth = 0;
  let separators = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === ':') members++;
      if (c === ',') separators++;
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      check(depth <= 12 && members + separators <= 4096);
    }
  }
  const page = JSON.parse(text, function (_key, value, context) {
    if (!Array.isArray(this)) members--;
    if (typeof value === 'number') check(Number.isSafeInteger(value) && context.source === String(value));
    return value;
  });
  check(members === 0); // Reject duplicated names, even with escaped spelling.
  return page;
}

async function receive(response, limit) {
  try {
    const headers = response.headersDistinct;
    check(response.statusCode === 200 && !headers.trailer);
    check(headers['content-type']?.length === 1
      && /^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(headers['content-type'][0]));
    const encoding = headers['content-encoding'];
    check(!encoding || (encoding.length === 1 && encoding[0].toLowerCase() === 'identity'));
    const declared = Number(response.headers['content-length'] ?? limit);
    check(Number.isSafeInteger(declared) && declared > 0 && declared <= limit);
    const bytes = Buffer.allocUnsafe(declared);
    let size = 0;
    for await (const chunk of response) {
      check(size + chunk.length <= declared);
      chunk.copy(bytes, size);
      size += chunk.length;
    }
    check(response.complete && !response.rawTrailers.length);
    return decode(bytes.subarray(0, size));
  } finally {
    if (!response.complete || !response.readableEnded) response.destroy();
  }
}

// Never let resolver configuration send the explicit localhost origin off-host.
function localhost(_name, options, done) {
  const v4 = { address: '127.0.0.1', family: 4 };
  const v6 = { address: '::1', family: 6 };
  if (options.all) return done(null, [v4, v6]);
  const target = options.family === 6 ? v6 : v4;
  done(null, target.address, target.family);
}

export function transport(peer, signal) {
  // pairId already checked the canonical origin. No global proxy agent,
  // credentials, redirect handling, response-supplied URL or automatic retry.
  const endpoint = new URL('/v3/changes', peer);
  const protocol = endpoint.protocol === 'https:' ? https : http;
  const agent = new protocol.Agent({
    keepAlive: true, maxSockets: 1, maxFreeSockets: 1, maxTotalSockets: 1, timeout: 6000,
  });

  async function request(lane, after, limit, wait) {
    const body = Buffer.from(JSON.stringify({ lane, after, limit, wait }));
    const options = {
      method: 'POST', agent, signal, maxHeaderSize: 8192, rejectUnauthorized: true,
      lookup: endpoint.hostname === 'localhost' ? localhost : undefined,
      headers: {
        Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store',
        'Content-Type': 'application/json', 'Content-Length': body.length,
      },
    };
    let deadline;
    try {
      return await new Promise((resolve, reject) => {
        const req = protocol.request(endpoint, options, response => {
          receive(response, lane === 'withdraw' ? 64 * 1024 : 2 * 1024 * 1024).then(resolve, reject);
        });
        req.maxHeadersCount = 0; // Bound bytes instead of silently dropping duplicate fields.
        req.on('error', reject);
        req.on('upgrade', (_response, socket) => {
          socket.destroy();
          reject(new Error('INVALID_BATCH'));
        });
        deadline = setTimeout(() => req.destroy(new Error('TIMEOUT')), wait ? 4500 : 1500);
        req.end(body);
      });
    } finally {
      clearTimeout(deadline);
    }
  }

  return { request, close: () => agent.destroy() };
}
