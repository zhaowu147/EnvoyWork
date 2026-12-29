import { createServer } from 'node:http';
import { bucket, createActions } from './actions.mjs';
import { createChanges } from './changes.mjs';
import { createMail } from './mail.mjs';
import { handleMcp, parseError } from './mcp.mjs';
import { createMerge } from './merge.mjs';
import { createMetrics, markOperation } from './metrics.mjs';
import { createPortable, portableChangesPath, portableRoutes, sendPortable } from './portable.mjs';
import { changesPath, createSite, mailPath, meshChangesPath, meshSearchPath, paths } from './site.mjs';
import {
  acceptsFullGuide, fail, readBody, readJSON, reject, send, sendResult,
  validateBody, validateOrigin, validateVersion,
} from './wire.mjs';
import { createHeadReader, headBytes, headPath } from './witness.mjs';

const routes = new Map(Object.entries(paths).map(([name, path]) => [path, name]));
const publicFiles = new Set(['home', 'manifest', 'skill', 'portableInfo']);

async function serve(req, res, site, run, feeds, server, head) {
  const portable = site.portable && portableRoutes.get(req.url);
  let name = portable ?? routes.get(req.url);
  const changes = feeds.get(req.url);
  if (changes) name = 'changes';
  if (site.info.mesh && req.url === meshSearchPath) name = 'meshSearch';
  if (site.info.mail && req.url === mailPath) name = 'mail';
  if (head && req.url === headPath) name = 'head';
  if (!name) fail('UNSUPPORTED');
  markOperation(res, portable ?? (changes && req.url === meshChangesPath ? 'meshChanges' : name));
  const mcp = name === 'mcp';
  const version = mcp ? validateVersion(req) : null;
  const method = publicFiles.has(name) ? 'GET' : 'POST';
  if (req.method !== method) {
    res.setHeader('Allow', method);
    return send(res, 405, { error: 'UNSUPPORTED' });
  }
  const limit = name === 'head' ? headBytes : undefined;
  validateBody(req, mcp, limit);
  if (method === 'GET') {
    // Even an empty GET is not complete at the request event. Let send()
    // retain its early-response close guard for refused or interrupted input.
    await readBody(req, 0);
    if (name === 'portableInfo') return sendPortable(res, site.portable.info());
    if (name === 'skill') {
      res.setHeader('Vary', 'Accept');
      const description = acceptsFullGuide(req.headers.accept) ? site.fullDescription : site.description;
      return send(res, 200, description.guide, 'text/markdown; charset=utf-8');
    }
    return send(res, 200, site.info);
  }

  if (req.headers.expect) res.writeContinue();
  let input;
  try {
    input = await readJSON(req, limit);
  } catch (error) {
    if (mcp && error.code === 'INVALID_INPUT') return parseError(res);
    throw error;
  }
  if (res.destroyed) return;
  if (mcp) return handleMcp(res, input, version, run, site);
  if (name === 'head') return send(res, 200, head(input, key => run('read', key, site, res)));
  if (changes) {
    const page = await changes.poll(input, res, server.listening);
    return portable ? sendPortable(res, page) : send(res, 200, page);
  }
  if (portable) return sendPortable(res, run(name, input, site, res));
  if (name === 'read' && site.info.batchRead && input && Object.hasOwn(input, 'keys')) {
    name = 'readBatch';
    markOperation(res, name);
  }
  sendResult(res, await run(name, input, site, res));
}

export function createGateway({
  directory, origin, alternatives, peer, mailbox, mesh, display, portable,
  batchRead = false, mergeReads = false, singleReadReserve = 0, proxySocket = false, metrics = false,
}) {
  if (typeof mergeReads !== 'boolean' || (mergeReads && (batchRead !== true || peer === undefined))) {
    throw new TypeError('INVALID_MERGE_READS');
  }
  if (!Number.isInteger(singleReadReserve) || singleReadReserve < 0 || singleReadReserve > 24
      || (singleReadReserve > 0 && (batchRead !== true || peer === undefined))) {
    throw new TypeError('INVALID_SINGLE_READ_RESERVE');
  }
  if (typeof proxySocket !== 'boolean' || (proxySocket && origin === undefined)) {
    throw new TypeError('INVALID_PROXY_SOCKET');
  }
  if (typeof metrics !== 'boolean') throw new TypeError('INVALID_METRICS');
  if (display !== undefined && (!mesh || typeof display !== 'function')) throw new TypeError('INVALID_DISPLAY');
  const mail = createMail(mailbox, { proxySocket });
  const carrier = createPortable(portable, origin, directory, mesh, mailbox?.key);
  const siteFor = createSite(origin, alternatives, peer, directory?.peopleEpoch, mailbox?.key, mesh, batchRead,
    display !== undefined, carrier);
  const head = createHeadReader(directory, origin, peer, siteFor.pair);
  const pending = head ? new Set() : null;
  const feeds = new Map();
  if (siteFor.pair) feeds.set(changesPath, createChanges(directory, siteFor.pair));
  if (mesh) feeds.set(meshChangesPath, createChanges(mesh.index));
  if (carrier) feeds.set(portableChangesPath, carrier.changes);
  const admit = bucket(480);
  let active = 0;

  const server = createServer({
    maxHeaderSize: 8192,
    headersTimeout: 5000,
    requestTimeout: 10000,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000,
  });
  const merge = mergeReads ? createMerge(directory, server) : null;
  const run = createActions(directory, siteFor.pair, feeds.get(changesPath)?.wake,
    mail, mesh?.index, singleReadReserve, merge, display);
  const observe = metrics ? createMetrics(server) : null;
  function handle(req, res) {
    observe?.(res);
    try {
      const site = siteFor(server.address());
      validateOrigin(req, site.node);
      admit(1, 'entry');
      if (active >= 64) fail('CAPACITY', 'inFlight');
      active++;
      observe?.inFlight(active);
      function release() {
        active--;
        observe?.inFlight(active);
      }
      const work = serve(req, res, site, run, feeds, server, head).catch(error => reject(res, error));
      if (pending) {
        pending.add(work);
        const forget = () => pending.delete(work);
        work.then(forget, forget);
      }
      res.once('close', () => {
        // A disconnected writer can still be waiting for durable confirmation.
        if (pending?.has(work)) work.then(release, release);
        else release();
      });
    } catch (error) {
      reject(res, error);
    }
  }
  server.on('request', handle);
  server.on('checkContinue', handle);
  if (feeds.size) {
    // The server's 'close' event fires only *after* pending responses finish.
    const close = server.close;
    server.close = function closeGateway(callback) {
      merge?.cancel();
      for (const feed of feeds.values()) feed.cancel();
      if (!pending || typeof callback !== 'function') return close.call(this, callback);
      return close.call(this, error => {
        Promise.allSettled(pending).then(() => callback.call(this, error));
      });
    };
  }
  // Header count truncation can silently lose an Origin. Bound the bytes instead.
  server.maxHeadersCount = 0;
  server.maxConnections = 256;
  server.setTimeout(10000);
  return server;
}
