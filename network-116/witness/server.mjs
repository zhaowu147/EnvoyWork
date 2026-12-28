import { createServer } from 'node:http';
import { once } from 'node:events';
import { openFeedSigner } from './feed-http.mjs';
import { openStore } from './store.mjs';
import { createWitness, displayPath, feedPath } from './service.mjs';

const limits = new Map([
  ['/v7/check', { rate: 600, concurrent: 96, bytes: 4096 }],
  ['/v7/observe', { rate: 120, concurrent: 32, bytes: 4096 }],
  ['/v7/refresh', { rate: 40, concurrent: 16, bytes: 4096 }],
]);
// At most 64 completed connections may wait for another request. Even if all
// stay idle, 192 of 256 slots remain for up to 144 v7 and 8 feed operations.
const keepAliveWatermark = 64;
const statuses = new Map([
  ['INVALID_INPUT', 400], ['INVALID_RECORD', 400], ['CAPACITY', 429],
  ['CONFLICT', 409], ['UNAVAILABLE', 503],
]);

function options(args) {
  const names = new Set(['--db', '--origin', '--a', '--b', '--port', '--mode', '--feed-key', '--display-roots']);
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!names.delete(args[i]) || !value?.trim() || value.startsWith('--')) throw new Error();
    values[args[i].slice(2)] = value;
  }
  const { db: path, origin: node, a, b, port, mode } = values;
  names.delete('--feed-key'); // Optional, but cannot appear twice.
  names.delete('--display-roots');
  const displayRoots = values['display-roots'] === 'on';
  if (values['display-roots'] !== undefined && (!displayRoots || !values['feed-key'])) throw new Error();
  if (names.size || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535
      || !['create', 'existing'].includes(mode)) throw new Error();
  const url = new URL(node);
  if (url.protocol === 'http:' && Number(url.port || 80) !== Number(port)) throw new Error();
  const host = url.protocol === 'https:' || url.hostname === 'localhost'
    ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '');
  if (host !== '::1' && !/^127(?:\.\d{1,3}){3}$/.test(host)) throw new Error();
  return { config: { path, node, a, b, mode, displayRoots }, port: Number(port), host, keyPath: values['feed-key'] };
}

function invalid() {
  throw Object.assign(new Error(), { code: 'INVALID_INPUT' });
}

function checkHeaders(req, limit, authority) {
  const fields = req.headersDistinct;
  if (req.httpVersion !== '1.1' || !fields.host || Object.values(fields).some(v => v.length !== 1)
      || req.headers.host !== authority
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'])
      || !/^[1-9]\d*$/.test(req.headers['content-length'])
      || Number(req.headers['content-length']) > limit) invalid();
  for (const name of ['transfer-encoding', 'content-encoding', 'trailer', 'upgrade', 'expect',
    'authorization', 'proxy-authorization', 'cookie', 'origin']) {
    if (fields[name]) invalid();
  }
}

// JSON.parse keeps only the last duplicate. Count every key token in the
// original bytes, including escaped spellings, against the two allowed levels.
function decode(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(text, (_key, item, context) => {
      if (typeof item === 'number'
          && (!Number.isSafeInteger(item) || context.source !== String(item))) invalid();
      return item;
    });
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    const keys = Object.keys(value).length + Object.keys(value.head ?? {}).length;
    const tokens = text.match(/"(?:[^"\\]|\\.)*"\s*:?/g) ?? [];
    if (tokens.filter(t => t.endsWith(':')).length !== keys) invalid();
    for (const item of Object.values(value)) {
      if (item && typeof item === 'object' && (item !== value.head || Array.isArray(item))) invalid();
    }
    if (value.head && Object.values(value.head).some(v => v && typeof v === 'object')) invalid();
    return value;
  } catch {
    invalid();
  }
}

function send(res, status, value) {
  if (res.destroyed || res.headersSent) return;
  const body = JSON.stringify(value);
  if ((res.req.url === feedPath || res.req.url === displayPath) && Buffer.byteLength(body) > 65536) {
    throw new Error();
  }
  if (status !== 200 || !res.req.complete) res.setHeader('Connection', 'close');
  res.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function listener(service, authority, canKeepAlive, store) {
  const budgets = new Map();
  for (const [path, limit] of limits) {
    budgets.set(path, { ...limit, active: 0, count: 0, start: performance.now() });
  }
  const subscription = { rate: 40, concurrent: 8, bytes: 4096, active: 0, count: 0, start: performance.now() };
  if (store.feed) {
    budgets.set(feedPath, subscription);
    if (store.displayFeed) budgets.set(displayPath, subscription);
  }
  return async function handle(req, res) {
    if (!canKeepAlive()) res.setHeader('Connection', 'close');
    const budget = budgets.get(req.url);
    if (req.method !== 'POST' || !budget) return send(res, 400, { error: 'INVALID_INPUT' });
    const now = performance.now();
    if (now - budget.start >= 1000) {
      budget.start = now;
      budget.count = 0;
    }
    if (budget.active >= budget.concurrent || budget.count >= budget.rate) {
      return send(res, 429, { error: 'CAPACITY' });
    }
    budget.count++;
    budget.active++;
    const feed = budget === subscription;
    const timeout = setTimeout(() => feed ? res.destroy() : req.destroy(), 3000);
    function release() {
      clearTimeout(timeout);
      budget.active--;
    }
    // Feed slots cover slow response readers as well as incomplete input.
    if (feed) res.once('close', release);
    try {
      checkHeaders(req, budget.bytes, authority);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (!feed) clearTimeout(timeout);
      if (!req.complete || req.rawTrailers.length) invalid();
      const input = decode(Buffer.concat(chunks));
      send(res, 200, await service.handle(req.url, input));
    } catch (err) {
      const error = statuses.has(err?.code) ? err.code : 'UNAVAILABLE';
      send(res, statuses.get(error), { error });
    } finally {
      if (!feed) release();
    }
  };
}

async function main() {
  const { config, port, host, keyPath } = options(process.argv.slice(2));
  const feed = keyPath ? openFeedSigner(keyPath, config.path) : undefined;
  if (feed) config.feedKey = feed.key;
  const store = openStore(config);
  let service;
  let server;
  try {
    service = createWitness(store, feed);
    let connections = 0;
    server = createServer({
      maxHeaderSize: 8192, headersTimeout: 3000, requestTimeout: 5000,
      connectionsCheckingInterval: 1000, keepAliveTimeout: 6000, keepAliveTimeoutBuffer: 0,
    }, listener(service, new URL(config.node).host, () => connections <= keepAliveWatermark, store));
    server.maxConnections = 256;
    server.on('connection', socket => {
      connections++;
      socket.once('close', () => { connections--; });
    });
    server.maxHeadersCount = 0; // Never discard excess headers before duplicate validation.
    const reject = (_req, res) => send(res, 400, { error: 'INVALID_INPUT' });
    server.on('checkContinue', reject);
    server.on('checkExpectation', reject);
    server.on('clientError', (_error, socket) => socket.destroy());
    server.listen({ port, host });
    await once(server, 'listening');
    const done = new Promise((resolve, reject) => {
      process.on('SIGINT', resolve);
      process.on('SIGTERM', resolve);
      server.once('error', reject);
      process.stdout.once('error', reject);
    });
    process.stdout.write(JSON.stringify({ stamp: store.stamp }) + '\n');
    await done;
  } finally {
    try {
      if (server?.listening) {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      await service?.close();
    } finally {
      store.close();
    }
  }
}

main().catch(() => {
  process.stderr.write('UNAVAILABLE\n');
  process.exitCode = 1;
});
