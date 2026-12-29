import { once } from 'node:events';
import {
  chmodSync, chownSync, linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pairId } from '../core/index.mjs';
import { digestString, isOwner, origin as canonicalOrigin } from '../core/wire.mjs';

const HOST = '127.0.0.1';
const DRAIN_MS = 5_000;
const LOCK_SUFFIX = '.116-lock';
const SQLITE_AUXILIARY = ['-wal', '-shm', '-journal'];

export const USAGE = 'node server.mjs --db FILE [--store-mode existing] [--store-guard on] '
  + '[--session-limit 8192] [--mail FILE [--mail-mode existing] [--mail-held-limit 4096]] '
  + '[--port 0..65535 | --proxy-socket ABSOLUTE_PATH] [--metrics aggregate] '
  + '[--origin ORIGIN [--peer ORIGIN [--witness ORIGIN --witness-stamp STAMP] '
  + '[--batch-read on [--single-read-reserve 1..24] [--merge-reads on]]] '
  + '[--portable FILE [--portable-neighbor ORIGIN]...] '
  + '[--mesh FILE [--neighbor ORIGIN]... [--display-db FILE --display-node ORIGIN '
  + '--display-pair PAIR --display-stamp STAMP --display-key KEY | '
  + '(--display-group MODE DB NODE PAIR STAMP KEY)...]]] '
  + '[--alternative ORIGIN]...';
const displayOptions = ['--display-db', '--display-node', '--display-pair', '--display-stamp', '--display-key'];
const encodedOptions = new Set(['--witness-stamp', '--display-pair', '--display-stamp']);
const stampPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const singleOptions = new Set([
  ...displayOptions,
  '--witness', '--witness-stamp',
  '--db', '--store-mode', '--mail', '--mail-mode', '--mesh', '--portable', '--origin', '--peer', '--port',
  '--batch-read', '--single-read-reserve', '--proxy-socket', '--metrics',
  '--merge-reads', '--session-limit', '--store-guard', '--mail-held-limit',
]);

function requireOption(valid) {
  if (!valid) throw new Error('INVALID_OPTIONS');
}

function databasePath(file) {
  requireOption(file && !/^(?:file:|:memory:)/i.test(file) && !file.includes('\0'));
  requireOption(!/[\\/]$/.test(file));
  const path = resolve(file);
  requireOption(!/(?:-shm|-wal|-journal|\.116-lock)$/i.test(path));
  return path;
}

function displaySpec(file, node, pair, stamp, key) {
  requireOption(file && file.trim() === file && !file.startsWith('--'));
  requireOption(canonicalOrigin(node) && digestString(pair) && stampPattern.test(stamp) && isOwner(key));
  return { path: databasePath(file), pin: { node, pair, stamp, key } };
}

// Parse only explicit options. In particular there is no implicit path, host,
// config file, environment fallback or positional compatibility mode.
export function parseOptions(args) {
  const values = new Map();
  const alternatives = [];
  const neighbors = new Set();
  const portableNeighbors = new Set();
  const groups = [];
  for (let i = 0; i < args.length;) {
    const name = args[i++];
    if (name === '--display-group') {
      requireOption(groups.length < 8 && i + 6 <= args.length);
      const mode = args[i++];
      requireOption(mode === 'create' || mode === 'existing');
      const spec = displaySpec(...args.slice(i, i + 5));
      i += 5;
      requireOption(!groups.some(({ pin }) => pin.node === spec.pin.node || pin.pair === spec.pin.pair));
      groups.push({ mode, ...spec });
      continue;
    }
    const value = args[i++];
    // A random base64url identifier can legitimately start with two dashes.
    requireOption(value && value.trim() === value && (encodedOptions.has(name) || !value.startsWith('--')));
    if (name === '--alternative') {
      alternatives.push(value);
      continue;
    }
    if (name === '--neighbor' || name === '--portable-neighbor') {
      requireOption(canonicalOrigin(value));
      const sources = name === '--neighbor' ? neighbors : portableNeighbors;
      if (sources === portableNeighbors) requireOption(!sources.has(value));
      sources.add(value);
      requireOption(sources.size <= 8);
      continue;
    }
    requireOption(singleOptions.has(name) && !values.has(name));
    values.set(name, value);
  }

  const port = values.get('--port') ?? '0';
  requireOption(/^(?:0|[1-9][0-9]{0,4})$/.test(port) && Number(port) <= 65535);
  const origin = values.get('--origin');
  const options = { path: databasePath(values.get('--db')), port: Number(port), origin, alternatives };
  if (values.has('--mail')) {
    options.mail = databasePath(values.get('--mail'));
  }
  if (values.has('--mesh')) {
    requireOption(canonicalOrigin(origin) && !neighbors.has(origin));
    options.mesh = databasePath(values.get('--mesh'));
    options.neighbors = [...neighbors];
  } else {
    requireOption(neighbors.size === 0);
  }
  if (values.has('--portable')) {
    requireOption(canonicalOrigin(origin) && !portableNeighbors.has(origin));
    options.portable = databasePath(values.get('--portable'));
    options.portableNeighbors = [...portableNeighbors];
  } else {
    requireOption(portableNeighbors.size === 0);
  }
  if (displayOptions.some(name => values.has(name))) {
    requireOption(options.mesh && !groups.length && displayOptions.every(name => values.has(name)));
    options.display = displaySpec(...displayOptions.map(name => values.get(name)));
  }
  if (groups.length) {
    requireOption(options.mesh);
    options.displayGroups = groups;
  }
  const stores = [options.path, options.mail, options.mesh, options.portable, options.display?.path,
    ...groups.map(group => group.path)].filter(Boolean);
  requireOption(new Set(stores).size === stores.length);
  if (values.has('--peer')) {
    // Use the signer's canonical origin checks before opening any files.
    options.peer = values.get('--peer');
    try {
      options.pair = pairId(origin, options.peer);
    } catch {
      throw new Error('INVALID_OPTIONS');
    }
  }
  if (values.has('--witness') || values.has('--witness-stamp')) {
    const node = values.get('--witness');
    const stamp = values.get('--witness-stamp');
    requireOption(options.peer && canonicalOrigin(node) && node !== origin && node !== options.peer);
    // 16 bytes leave two data bits in the final base64url character.
    requireOption(stamp && stampPattern.test(stamp));
    options.witness = { node, stamp };
  }
  if (values.has('--batch-read')) {
    requireOption(options.peer && values.get('--batch-read') === 'on');
    options.batchRead = true;
  }
  if (values.has('--single-read-reserve')) {
    const reserve = values.get('--single-read-reserve');
    requireOption(options.batchRead && /^[1-9][0-9]?$/.test(reserve) && Number(reserve) <= 24);
    options.singleReadReserve = Number(reserve);
  }
  if (values.has('--merge-reads')) {
    requireOption(options.batchRead && values.get('--merge-reads') === 'on');
    options.mergeReads = true;
  }
  if (values.has('--session-limit')) {
    requireOption(values.get('--session-limit') === '8192');
    options.sessionLimit = 8192;
  }
  if (values.has('--store-guard')) {
    requireOption(values.get('--store-guard') === 'on');
    options.storeGuard = true;
  }
  if (values.has('--mail-held-limit')) {
    requireOption(options.mail && values.get('--mail-held-limit') === '4096');
    options.mailHeldLimit = 4096;
  }
  if (values.has('--metrics')) {
    requireOption(values.get('--metrics') === 'aggregate');
    options.metrics = true;
  }
  if (values.has('--mail-mode')) {
    requireOption(options.mail && values.get('--mail-mode') === 'existing');
    options.existing = true;
  }
  if (values.has('--store-mode')) {
    requireOption(values.get('--store-mode') === 'existing' && (!options.mail || options.existing));
    options.storeExisting = true;
  }
  if (values.has('--proxy-socket')) {
    const socket = values.get('--proxy-socket');
    requireOption(!values.has('--port') && canonicalOrigin(origin));
    requireOption(isAbsolute(socket) && databasePath(socket) === socket && socket.isWellFormed());
    requireOption(!stores.includes(socket));
    options.proxySocket = socket;
  }
  return options;
}

const catalogCounters = [
  'active', 'activeLimit', 'retained', 'retainedLimit', 'pageSize', 'pageCount', 'freePages',
  'usedPages', 'maxPages', 'sessionLimit', 'sessions', 'pools', 'pages', 'references', 'cleanupFailures',
];
const mailCounters = [
  'held', 'pending', 'bytes', 'boxes', 'controls', 'fileBytes', 'reusableBytes', 'usedPageBytes', 'heldLimit',
];

// Copy only fixed, anonymous counts. A failed store cannot suppress a
// healthy store's readings or turn into an apparent zero.
function sample(store, counters) {
  if (store === undefined) return undefined;
  try {
    const data = store.usage();
    const result = {};
    for (const key of counters) {
      const count = data[key];
      if (!Number.isSafeInteger(count) || count < 0) return { unavailable: true };
      result[key] = count;
    }
    if (counters === catalogCounters) {
      const level = data.level;
      if (!['ok', 'warning', 'paused'].includes(level)) return { unavailable: true };
      result.level = level;
    }
    return result;
  } catch {
    return { unavailable: true };
  }
}

export function observeStorage(server, { directory, mesh, portable, mail }, output = process.stderr) {
  let timer;
  let writing = false;
  function flush() {
    // As with gateway_metrics, skip a sample rather than buffer behind a slow pipe.
    if (writing || output.destroyed || output.writableNeedDrain) return;
    const line = JSON.stringify({
      event: 'storage_metrics', directory: sample(directory, catalogCounters),
      mesh: sample(mesh, catalogCounters), portable: sample(portable, catalogCounters),
      mail: sample(mail, mailCounters),
    });
    function done() {
      output.off('error', done);
      writing = false;
    }
    try {
      writing = true;
      output.once('error', done);
      output.write(line + '\n', error => { if (!error) done(); });
    } catch {
      done();
    }
  }
  server.once('listening', () => {
    timer = setInterval(flush, 60_000).unref();
  });
  server.once('close', () => {
    clearInterval(timer);
    flush();
  });
}

function checkFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('INVALID_PATH');
  return info;
}

// Use the OS lock of a separate, empty SQLite file, not a PID that could
// be stale after a crash. Never unlink a live lock or mutate the data schema.
export function lockDirectory(path, { existingOnly = false, createOnly = false, reserved = [] } = {}) {
  const file = checkFile(path);
  if (createOnly && file) throw new Error('INVALID_PATH');
  const lockPath = path + LOCK_SUFFIX;
  const existing = checkFile(lockPath);
  if (existing && existing.size !== 0) throw new Error('INVALID_LOCK');
  for (const suffix of SQLITE_AUXILIARY) {
    if (checkFile(path + suffix) && createOnly) throw new Error('INVALID_PATH');
    // Only the real directory can have a persistent recovery journal.
    if (checkFile(lockPath + suffix)) throw new Error('INVALID_LOCK');
  }
  if (existingOnly) {
    // The primary locks already exist, even for a newly configured database.
    // Compare their file identities before treating any busy lock as optional.
    if (existing && reserved.some(other => sameFile(existing, lstatSync(other + LOCK_SUFFIX)))) {
      throw new Error('INVALID_PATH');
    }
    if (!file) return null;
  }
  let lock;
  try {
    lock = new DatabaseSync(lockPath);
    // Even an empty exclusive transaction can create a journal. Keep this
    // lock-only journal in memory so process death leaves just the empty file.
    // This connection never opens the actual directory or any of its data.
    lock.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock?.close();
    if (existingOnly && error.code === 'ERR_SQLITE_ERROR') return null;
    throw error;
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// libuv unlinks its original bind path on close. Bind inside a private
// temporary directory and publish a second name without replacing anything.
// This also protects a replacement at the public name during normal shutdown.
export function prepareSocket(path) {
  const parent = dirname(path);
  const dir = lstatSync(parent);
  const max = process.platform === 'linux' ? 107 : 103;
  requireOption(dir.isDirectory() && dir.uid === process.geteuid());
  requireOption([0o700, 0o750].includes(dir.mode & 0o7777));
  requireOption(Buffer.byteLength(path) <= max && Buffer.byteLength(join(parent, '.sXXXXXX/s')) <= max);
  requireOption(!lstatSync(path, { throwIfNoEntry: false }));
  const temp = mkdtempSync(join(parent, '.s'));
  const bound = join(temp, 's');
  let published;
  return {
    path: bound,
    publish() {
      const socket = lstatSync(bound);
      if (!socket.isSocket() || socket.uid !== dir.uid || !sameFile(dir, lstatSync(parent))) {
        throw new Error('INVALID_SOCKET');
      }
      if (socket.gid !== dir.gid) chownSync(bound, dir.uid, dir.gid);
      chmodSync(bound, 0o660);
      const ready = lstatSync(bound);
      if (!sameFile(socket, ready) || ready.gid !== dir.gid || (ready.mode & 0o7777) !== 0o660) {
        throw new Error('INVALID_SOCKET');
      }
      linkSync(bound, path);
      published = ready;
    },
    [Symbol.dispose]() {
      if (published) {
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (current?.isSocket() && sameFile(current, published)) unlinkSync(path);
      }
      rmdirSync(temp);
    },
  };
}

async function drain(server) {
  if (!server.listening) return;
  const deadline = setTimeout(() => server.closeAllConnections(), DRAIN_MS);
  try {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  } finally {
    clearTimeout(deadline);
  }
}

// As in the previous discovery launcher, the listener closes before the
// directory. The 116 service never initializes legacy identities or stores.
export async function serve(server, target, ...starters) {
  const socket = typeof target === 'number' ? null : target;
  const stopped = Promise.withResolvers();
  const stop = () => stopped.resolve();
  const failed = error => stopped.resolve(error);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdout.on('error', failed);
  server.on('error', failed);
  try {
    server.listen(socket ? { path: socket.path } : { host: HOST, port: target });
    await once(server, 'listening');
    const active = [];
    try {
      for (const start of starters) active.push(start());
      socket?.publish();
      process.stdout.write(socket ? 'PROXY_SOCKET_READY\n' : `http://${HOST}:${server.address().port}\n`);
      const error = await stopped.promise;
      if (error) throw error;
    } finally {
      // Also stop workers started before another worker failed to initialize.
      // A rejected stop must never let either worker run against a closed DB.
      const outcomes = await Promise.allSettled(active.map(async worker => worker.stop()));
      if (outcomes.some(result => result.status === 'rejected')) throw new Error('STOP_FAILED');
    }
  } finally {
    try {
      await drain(server);
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      process.stdout.off('error', failed);
      server.off('error', failed);
    }
  }
}
