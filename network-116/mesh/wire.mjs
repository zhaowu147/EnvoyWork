// Strict UTF-8/JSON decoder, bounded response reader and localhost resolver
// adapted from ../sync/wire.mjs. Each feed has two fixed paths.
import http from 'node:http';
import https from 'node:https';
import { pairId } from '../core/index.mjs';
import { MESH_WAIT_MS, MESH_WAIT_PREFERENCE, verifyCard } from '../core/mesh.mjs';
import { copyFields } from '../core/wire.mjs';

const directMs = 1500;
const idleSocketMs = 9000;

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

async function receive(response, limit, count) {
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
      count(chunk.length);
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

function portableIdentity(info, node) {
  const site = copyFields(info, ['network', 'version', 'node', 'portable']);
  check(site.network === 'EnvoyWork' && site.version === '116' && site.node === node);
  const capability = copyFields(site.portable, ['version', 'card']);
  check(capability.version === 1);
  const { key, until, peer, mailKey } = verifyCard(capability.card, node);
  check(peer === null && mailKey === null);
  return { key, until };
}

function identity(info, node) {
  const now = Date.now();
  check(info?.network === 'EnvoyWork' && info.version === '116' && info.node === node
    && info.mesh?.version === 1 && Number.isSafeInteger(info.expiresAt) && info.expiresAt > now);
  const body = verifyCard(info.mesh.card, node, now);
  if (body.peer === null) {
    check(info.phase === 1 && info.scope === 'local' && info.peer === undefined && info.pair === undefined);
  } else {
    check(info.phase === 3 && info.scope === 'pair' && info.peer === body.peer
      && info.pair === pairId(node, body.peer));
  }
  check(body.mailKey === null ? info.mail === undefined
    : info.mail?.version === 1 && info.mail.key === body.mailKey);
  return { key: body.key, until: Math.min(body.until, info.expiresAt) };
}

export function neighbor(node, signal, stats, portable = false) {
  const manifest = new URL(portable ? '/v11/info' : '/.well-known/envoywork.json', node);
  const changes = new URL(portable ? '/v11/changes' : '/v6/changes', node);
  const identify = portable ? portableIdentity : identity;
  const protocol = manifest.protocol === 'https:' ? https : http;
  const agent = new protocol.Agent({
    keepAlive: true, maxSockets: 1, maxFreeSockets: 1, maxTotalSockets: 1, timeout: idleSocketMs,
  });
  let key;
  let connection;
  let observed;
  let validUntil = 0;
  let bytes = 0;

  function count(size) {
    stats.bytes += size;
    bytes += size;
  }

  async function request(input) {
    signal.throwIfAborted();
    const data = input && Buffer.from(JSON.stringify(input));
    const waiting = input?.lane === 'withdraw' && Boolean(input.wait);
    const timeout = waiting ? MESH_WAIT_MS + directMs : directMs;
    const headers = { Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store' };
    if (waiting) headers.Prefer = MESH_WAIT_PREFERENCE;
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    // Override the idle timeout on both fresh and reused sockets. The agent
    // restores its idle policy when a response releases the connection.
    const options = {
      method: data ? 'POST' : 'GET', headers, signal, agent, timeout,
      maxHeaderSize: 8192, rejectUnauthorized: true,
      lookup: manifest.hostname === 'localhost' ? localhost : undefined,
    };
    const limit = input?.lane === 'state' ? 2 * 1024 * 1024 : 64 * 1024;
    stats.requests++;
    let deadline;
    try {
      return await new Promise((resolve, reject) => {
        const req = protocol.request(data ? changes : manifest, options, response => {
          if (waiting && response.statusCode === 400) {
            response.destroy();
            reject(Object.assign(new Error('WAIT_REFUSED'), { code: 'WAIT_REFUSED' }));
            return;
          }
          const socket = response.socket;
          receive(response, limit, count).then(value => resolve({ value, socket }), reject);
        });
        req.maxHeadersCount = 0;
        req.on('error', reject);
        req.on('upgrade', (_response, socket) => {
          socket.destroy();
          reject(new Error('INVALID_RESPONSE'));
        });
        // Response traffic must never extend the absolute request deadline.
        deadline = setTimeout(() => req.destroy(new Error('TIMEOUT')), timeout);
        req.end(data);
      });
    } finally {
      clearTimeout(deadline);
    }
  }

  async function authorize(expected) {
    stats.cards++;
    const { value } = await request();
    const card = identify(value, node);
    check((!key || card.key === key) && (!expected || card.key === expected));
    key = card.key;
    validUntil = card.until;
  }

  return {
    get key() { return key; },
    get bytes() { return bytes; },
    async page(input, expected) {
      // Recheck after a connection change, a failed request or an expired
      // lease. A nonempty response also gets a fresh check before any merge.
      // GET may close its own connection. Track the changes socket separately
      // so a close-after-GET gateway does not force a new GET on every poll.
      const checked = !key || connection?.destroyed || Date.now() >= validUntil;
      if (checked) await authorize(expected);
      check(!expected || key === expected);
      const { value, socket } = await request(input);
      if ((!checked && connection !== socket) || Date.now() >= validUntil || value?.items?.length
          || (observed && observed !== value?.epoch)) {
        await authorize(expected);
      }
      observed = value?.epoch;
      connection = socket;
      return value;
    },
    invalidate() { validUntil = 0; },
    close() { agent.destroy(); },
  };
}
