import { once } from 'node:events';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerWindowMs, tariff } from '../protocol/client.mjs';
import { isAddress, parseJSON, verify } from '../protocol/verify.mjs';
import { openStore } from '../store/index.mjs';
import { parseFailure, rpc } from './mcp.mjs';

const inspection = 'An invitation grants no access. The creator must verify and admit the exact responding trade address. '
  + 'After admission the operator can inspect all shared history, earlier events, actors, timestamps and every file '
  + 'version, even after closure. Reviews are logged. Records are retained for the life of this store. ';
const policy = inspection
  + 'Joining permits conversation and file exchange only. There are no fees, settlement or contractual obligations.';
const simulationPolicy = inspection
  + 'Simulation only. No real funds or contract. Negotiation is free. Simulated escrow is mandatory for formal work. '
  + 'Both owners must approve the exact terms, fees and beneficiaries. The buyer separately authorizes funding. '
  + 'Only confirmed ledger funding establishes coverage. Acceptance never releases funds. '
  + 'Release requires separate buyer authorization. A full refund requires both owners and reverses all fees. '
  + `Escrow costs ${tariff.standardBps / 100}% or ${tariff.flat} minor units. The platform charges ${tariff.platform} minor units once. `
  + `The parties choose each split. Bank channels are free. Card costs the buyer ${tariff.cardBps / 100}% `
  + `and fast payout costs the seller ${tariff.fastBps / 100}%.`;
const disputePolicy = simulationPolicy
  + ' The reviewer is read-only. A separate human arbitrator can inspect only referred spaces, including their '
  + 'full history and files. Access is logged. Approve this authority and the costs with the agreement. '
  + 'A challenge freezes ordinary fulfillment. Mutual resolution costs nothing extra. After both responses '
  + `and an objection, a ruling requires voluntary simulated advances of ${tariff.legacyAdvance} minor units per owner. `
  + 'The decision sets the seller share of principal, net payout and each retained fee. '
  + `The buyer pays the seller percentage of one combined cost of ${tariff.legacyAdvance} and the seller pays the remainder. `
  + 'Returns include unused advances. '
  + 'A decision needs explicit execution by either owner and ledger confirmation. '
  + 'An open cancellation must be withdrawn or explicitly declined by the other owner during execution. '
  + 'Silence or a missing advance never decides a case. A joint refund reverses all advances.';
const decisionPolicy = 'Local simulation. Joining is free and creates no order. '
  + 'After admission the operator may inspect every event and file version, including earlier records. '
  + 'The reviewer is read-only. A separate human arbitrator can inspect only referred spaces. '
  + 'Inspections are logged. Records are retained and accessible after closure for the life of the store. '
  + 'Formal work requires simulated escrow. Both owners approve terms and fees. '
  + `Escrow costs ${tariff.standardBps / 100}% or ${tariff.flat} minor units plus a platform fee of ${tariff.platform}. `
  + `Agree on each split. Bank channels are free. Card costs the buyer ${tariff.cardBps / 100}% and fast payout costs the seller ${tariff.fastBps / 100}%. `
  + 'The buyer authorizes funding, acceptance and release separately. A challenge freezes ordinary work. '
  + `The human may decide once after an answer or ${answerWindowMs / 3_600_000} hours from the challenge. `
  + 'One answer is allowed until decision. Silence implies no fault or consent. '
  + 'Review is included. No advance or second review. The seller share scales net payout and retained fees. '
  + 'Either owner can separately execute the ruling. A joint refund before execution reverses all fees. '
  + 'Verify the ledger receipt before reporting settlement.';
const policies = new Map([
  ['trade-3.1', policy], ['trade-3.2', simulationPolicy],
  ['trade-3.3', disputePolicy], ['trade-3.5', decisionPolicy],
]);
const statusCodes = new Map([
  ['INVALID', 400], ['DENIED', 403], ['NOT_FOUND', 404], ['CONFLICT', 409],
  ['EXPIRED', 410], ['LIMIT', 429], ['UNAVAILABLE', 503],
]);
const bodyLimit = 2 * 1024 * 1024;
const maxActive = 16;
const json = 'application/json; charset=utf-8';
const paths = new Map([
  ['/', 'web/index.html'], ['/index.html', 'web/index.html'],
  ['/web/site.css', 'web/site.css'], ['/web/app.mjs', 'web/app.mjs'],
  ['/web/deal.mjs', 'web/deal.mjs'],
  ['/web/dispute.mjs', 'web/dispute.mjs'],
  ['/web/current.mjs', 'web/current.mjs'], ['/web/decision.mjs', 'web/decision.mjs'],
  ['/web/receipts.mjs', 'web/receipts.mjs'],
  ['/protocol/client.mjs', 'protocol/client.mjs'], ['/SKILL.md', 'SKILL.md'],
]);
const types = { html: 'text/html', css: 'text/css', mjs: 'text/javascript', md: 'text/markdown' };

function selectGuide(bytes, rules) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parts = source.split(/^<!-- (trade-3\.\d+) -->\n/m);
  const guides = new Map();
  for (let i = 1; i < parts.length; i += 2) {
    const label = parts[i];
    const guide = parts[i + 1].trim();
    if (!policies.has(label) || guides.has(label) || !guide) throw new Error('UNAVAILABLE');
    guides.set(label, guide);
  }
  if (parts[0].trim() || guides.size !== policies.size) throw new Error('UNAVAILABLE');
  return Buffer.from(guides.get(rules) + '\n');
}

function publicFiles(rules) {
  const cache = new Map();
  return name => {
    if (!cache.has(name)) {
      const url = new URL('../' + name, import.meta.url);
      if (!lstatSync(dirname(fileURLToPath(url))).isDirectory()) throw new Error('UNAVAILABLE');
      const fd = openSync(url, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.size > bodyLimit) throw new Error('UNAVAILABLE');
        const bytes = readFileSync(fd);
        cache.set(name, name === 'SKILL.md' ? selectGuide(bytes, rules) : bytes);
      } finally {
        closeSync(fd);
      }
    }
    return cache.get(name);
  };
}

function errorBody(code) {
  return { ok: false, error: statusCodes.has(code) ? code : 'UNAVAILABLE' };
}

function send(res, status, body, type = json) {
  if (res.destroyed || res.writableEnded) return;
  const bytes = body === undefined ? Buffer.alloc(0)
    : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  if (body !== undefined) res.setHeader('Content-Type', type);
  res.writeHead(status, { 'Content-Length': bytes.length });
  res.end(bytes);
}

function reject(req, res, code, status = statusCodes.get(code)) {
  if (!req.readableEnded) res.setHeader('Connection', 'close');
  if (status === 429) res.setHeader('Retry-After', '1');
  send(res, status, errorBody(code));
}

// A loopback client may already be writing when we reject its Content-Length.
// Flush the whole refusal immediately, then briefly discard incoming bytes
// without storing them. Closing with a full receive buffer can reset the reply.
function rejectLength(req, res) {
  const bytes = Buffer.from(JSON.stringify(errorBody('LIMIT')));
  res.writeHead(413, { 'Content-Type': json, 'Content-Length': bytes.length, Connection: 'close' });
  res.write(bytes);
  let discarded = 0;
  const timer = setTimeout(finish, 250);
  function finish() {
    clearTimeout(timer);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  res.once('close', () => clearTimeout(timer));
  req.once('end', finish);
  req.on('data', chunk => {
    discarded += chunk.length;
    if (discarded >= bodyLimit) finish();
  });
}

function permitted(req, origin) {
  const h = req.headersDistinct;
  if (h.host?.length !== 1 || 'http://' + h.host[0] !== origin) return false;
  if (h.origin && (h.origin.length !== 1 || h.origin[0] !== origin)) return false;
  if (h.authorization || h['proxy-authorization']) return false;
  if (req.method === 'POST' && h['sec-fetch-site']?.some(site => site !== 'same-origin' && site !== 'none')) {
    return false;
  }
  return true;
}

async function readBody(req, limit) {
  // Keep one bounded buffer even if a client sends many very small chunks.
  const bytes = Buffer.allocUnsafe(Number(req.headers['content-length'] ?? limit));
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (length + chunk.length > bytes.length) return null;
    chunk.copy(bytes, length);
    length += chunk.length;
  }
  if (!req.complete) throw new Error('UNAVAILABLE');
  return bytes.subarray(0, length);
}

// An MCP text result escapes the JSON a second time. Both transports must
// paginate identically, even for a full page of 8 KiB control-character strings.
function boundedPage(op, page) {
  if (op !== 'history' && op !== 'recent' && op !== 'refer') return page;
  let remaining = bodyLimit - 8192; // Space summary, escaped RPC id and both envelopes.
  for (const [i, event] of page.events.entries()) {
    remaining -= Buffer.byteLength(JSON.stringify(JSON.stringify(event)));
    if (remaining < 0) {
      // Only forward history can legally return a shorter prefix. Never truncate an exact selection.
      if (op !== 'history') throw Object.assign(new Error('LIMIT'), { code: 'LIMIT' });
      if (i === 0) throw new Error('UNAVAILABLE');
      return { ...page, events: page.events.slice(0, i), next: page.events[i - 1].seq };
    }
  }
  return page;
}

function actions(store) {
  return packet => {
    try {
      const checked = verify(packet, store.provider);
      const result = store.execute(checked);
      return { ok: true, result: boundedPage(checked.action.op, result) };
    } catch (error) {
      return errorBody(error?.code);
    }
  };
}

async function route(req, res, service) {
  const { origin, description, publicFile, execute } = service;
  const path = req.url;
  if (!permitted(req, origin)) return reject(req, res, 'DENIED');
  const post = path === '/v1/action' || path === '/mcp';
  if (!post && path !== '/v1/provider' && !paths.has(path)) return reject(req, res, 'NOT_FOUND');
  if (req.method !== (post ? 'POST' : 'GET')) {
    res.setHeader('Allow', post ? 'POST' : 'GET');
    return reject(req, res, 'INVALID', 405);
  }
  const headers = req.headersDistinct;
  if (headers['content-encoding']) return reject(req, res, 'INVALID', 415);
  const size = Number(req.headers['content-length'] ?? 0);
  if (!post) {
    if (size || headers['transfer-encoding']) return reject(req, res, 'INVALID');
    await readBody(req, 0);
    if (path === '/v1/provider') return send(res, 200, description.provider);
    const name = paths.get(path);
    return send(res, 200, publicFile(name), types[name.split('.').at(-1)] + '; charset=utf-8');
  }
  if (size > bodyLimit) return rejectLength(req, res);
  if (headers['content-type']?.length !== 1
      || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'])) {
    return reject(req, res, 'INVALID', 415);
  }
  const bytes = await readBody(req, bodyLimit);
  if (!bytes) return reject(req, res, 'LIMIT', 413);
  if (res.destroyed || req.socket.destroyed || service.closing) return reject(req, res, 'UNAVAILABLE');

  let input;
  try {
    input = parseJSON(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    if (error.code === 'LIMIT') return reject(req, res, 'LIMIT', 413);
    if (path === '/mcp') return send(res, 400, parseFailure().body);
    return reject(req, res, 'INVALID');
  }
  if (path === '/mcp') {
    const result = rpc(input, req.headers['mcp-protocol-version'], description, execute);
    return send(res, result.status, result.body);
  }
  const body = execute(input);
  if (!body.ok) return reject(req, res, body.error);
  send(res, 200, body);
}

function handler(service) {
  let active = 0;
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; "
      + "connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (service.closing) return reject(req, res, 'UNAVAILABLE');
    if (active >= maxActive) return reject(req, res, 'LIMIT');

    active++;
    const deadline = setTimeout(() => res.destroy(), 15_000);
    res.once('close', () => {
      clearTimeout(deadline);
      active--;
    });
    route(req, res, service).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else reject(req, res, 'UNAVAILABLE');
    });
  };
}

export async function start({ dir, mode, reviewer, port = 0, escrowDir, arbitrator, rules } = {}) {
  const simulation = escrowDir !== undefined;
  const disputes = arbitrator !== undefined;
  if (!isAddress(reviewer) || !Number.isInteger(port) || port < 0 || port > 65535
      || typeof dir !== 'string' || !dir.trim() || !['create', 'existing'].includes(mode)
      || (rules !== undefined && (rules !== 'trade-3.5' || !disputes))
      || (disputes && (!simulation || !isAddress(arbitrator) || arbitrator === reviewer))
      || (simulation && (typeof escrowDir !== 'string' || !escrowDir.trim() || resolve(dir) === resolve(escrowDir)))) {
    throw Object.assign(new Error('INVALID'), { code: 'INVALID' });
  }
  const selected = rules ?? (disputes ? 'trade-3.3' : simulation ? 'trade-3.2' : 'trade-3.1');
  const publicFile = publicFiles(selected);
  const guide = publicFile('SKILL.md').toString('utf8');
  const service = { publicFile, closing: false };
  const server = createServer({
    headersTimeout: 5_000, requestTimeout: 15_000, connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000, maxHeaderSize: 16 * 1024,
  }, handler(service));
  server.maxConnections = 64;
  server.maxHeadersCount = 0; // Inspect every header inside the byte cap, including duplicate origins.
  server.maxRequestsPerSocket = 100;
  server.setTimeout(15_000);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let store;
  try {
    // Bind first so a port collision cannot create a store that the caller never saw.
    store = openStore({ dir, mode, reviewer, escrowDir, arbitrator, rules });
    const validLedger = simulation
      ? typeof store.ledger === 'string' && /^[0-9a-f]{32}$/.test(store.ledger)
      : store.ledger === undefined;
    if (!validLedger || store.arbitrator !== arbitrator || (store.rules !== undefined && store.rules !== selected)) {
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    }
  } catch (error) {
    await new Promise(resolve => server.close(resolve));
    store?.close();
    throw error;
  }
  const provider = store.provider;
  service.origin = origin;
  const info = simulation ? {
    v: 1, provider, rules: selected, reviewer, policy: policies.get(selected),
    simulation: true, ledger: store.ledger,
    ...(disputes ? { arbitrator } : {}),
  } : { v: 1, provider, rules: selected, policy, reviewer };
  service.description = { provider: info, guide };
  service.execute = actions(store);

  let closing;
  function close() {
    service.closing = true;
    closing ??= new Promise(resolve => {
      const force = setTimeout(() => server.closeAllConnections(), 2_000);
      server.close(() => {
        clearTimeout(force);
        resolve();
      });
    }).then(() => store.close());
    return closing;
  }
  return { origin, provider, close };
}
