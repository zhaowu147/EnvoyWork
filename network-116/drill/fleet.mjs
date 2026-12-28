import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

const HOST = '127.0.0.1';
const PEERS = [1, 0, 3, 2, null, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13];
const START_BATCH = 3;
const START_MS = 15_000;
const STOP_MS = 12_000;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

async function reserve(origins, signal) {
  // Hold every ephemeral port until the whole topology is known.
  await using reservations = new AsyncDisposableStack();
  for (let i = 0; i < PEERS.length; i++) {
    signal.throwIfAborted();
    const socket = reservations.use(createServer(client => client.destroy()));
    socket.listen({ host: HOST, port: 0 });
    await once(socket, 'listening');
    origins[i] = `http://${HOST}:${socket.address().port}`;
  }
  if (new Set(origins).size !== PEERS.length) throw failure('PORT_COLLISION');
  Object.freeze(origins);
}

function argumentsFor(i, origins) {
  const args = [
    '--db', 'directory.sqlite', '--mesh', 'mesh.sqlite',
    '--origin', origins[i], '--port', new URL(origins[i]).port,
  ];
  if (PEERS[i] !== null) {
    args.push('--peer', origins[PEERS[i]], '--mail', 'mail.sqlite');
  }
  for (const offset of [-4, -1, 1, 4]) {
    const neighbor = origins[i + offset];
    if (neighbor) args.push('--neighbor', neighbor);
  }
  return args;
}

function launch(cwd, entry, args, origin, signal) {
  mkdirSync(cwd, { mode: 0o700 });
  const child = spawn(process.execPath, [entry, ...args], {
    cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const ready = Promise.withResolvers();
  const exited = new Promise(resolve => {
    child.once('close', code => {
      ready.reject(failure('SITE_EXITED'));
      resolve(code);
    });
  });
  const failed = () => ready.reject(failure('SITE_FAILED'));
  child.on('error', failed);
  child.stdout.on('error', failed);

  // Only the CLI's exact startup line counts. Drain all other output silently.
  const expected = origin + '\n';
  let received = '';
  let announced = false;
  function read(chunk) {
    received += chunk;
    if (received.length < expected.length && expected.startsWith(received)) return;
    child.stdout.off('data', read);
    announced = received.startsWith(expected);
    if (announced) ready.resolve();
    else failed();
  }
  child.stdout.setEncoding('utf8').on('data', read);
  const timer = setTimeout(failed, START_MS);
  signal.addEventListener('abort', failed, { once: true });
  const startup = ready.promise.finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', failed);
  });

  const alive = () => !!child.pid && child.exitCode === null && child.signalCode === null;
  let stopping;
  async function terminate() {
    const running = alive();
    if (running) child.kill('SIGTERM');
    let forced = false;
    const deadline = setTimeout(() => {
      forced = true;
      child.kill('SIGKILL');
    }, STOP_MS);
    try {
      const code = await exited;
      // Before serve() installs its signal handler, cancelling a startup
      // causes the OS to terminate the child directly.
      const cancelled = signal.aborted && !announced && child.signalCode === 'SIGTERM';
      if (forced || !running || (code !== 0 && !cancelled)) throw failure('SITE_STOP_FAILED');
    } finally {
      clearTimeout(deadline);
    }
  }
  return { startup, alive, stop: () => stopping ??= terminate() };
}

export function createFleet({ root, serverRoot }) {
  const origins = Array(PEERS.length);
  const sites = [];
  const controller = new AbortController();
  const { signal } = controller;
  let starting;
  let closing;

  async function run() {
    await reserve(origins, signal);
    const entry = join(serverRoot, 'server.mjs');
    for (let i = 0; i < origins.length; i += START_BATCH) {
      signal.throwIfAborted();
      await Promise.all(origins.slice(i, i + START_BATCH).map(async (origin, offset) => {
        const index = i + offset;
        const cwd = join(root, `site-${index}`);
        sites[index] = launch(cwd, entry, argumentsFor(index, origins), origin, signal);
        await sites[index].startup;
      }));
    }
    if (!origins.every((_, i) => alive(i))) throw failure('SITE_EXITED');
  }

  function alive(index) {
    return sites[index]?.alive() ?? false;
  }

  async function stop(indices) {
    const results = await Promise.allSettled(indices.map(async i => sites[i].stop()));
    if (results.some(result => result.status === 'rejected')) throw failure('FLEET_STOP_FAILED');
  }

  async function dispose() {
    controller.abort();
    await starting?.catch(() => {});
    await stop(Object.keys(sites).map(Number));
  }

  function close() {
    return closing ??= dispose();
  }

  async function start() {
    if (starting || closing) throw failure('FLEET_ALREADY_USED');
    starting = run();
    try {
      await starting;
    } catch {
      await close().catch(() => {});
      throw failure('FLEET_START_FAILED');
    }
  }

  return { start, stop, close, origins, alive };
}
