// The CLI owns all configuration and database decisions. As in G7, only
// the isolated index loads a read-only, out-of-package HTTP counter.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openRelay } from '../../test/relay.mjs';

export async function indexSite(stack, root, server, groups, signal) {
  const cwd = join(root, 'index');
  mkdirSync(cwd, { mode: 0o700 });
  const relay = await openRelay({ after: cleanup => stack.defer(cleanup) });
  const observer = join(import.meta.dirname, 'observe.mjs');
  const files = ['first.db', 'second.db'];
  const counts = groups.map(() => ({ attempts: 0, answered: 0 }));
  let unexpected = 0;
  let running;

  function startArgs(mode) {
    const fresh = mode === 'create';
    const bindings = groups.map(({ fixed }, i) => [
      '--display-group', fresh ? 'create' : 'existing', files[mode === 'swapped' ? 1 - i : i],
      fixed.node, fixed.pair, fixed.stamp, fixed.key,
    ]);
    if (mode === 'mixed') {
      // Both bindings refer to their own valid, existing databases. Only
      // the choice of syntax is wrong, not the paths or the identities.
      const first = groups[0].fixed;
      bindings[0] = [
        '--display-db', files[0], '--display-node', first.node, '--display-pair', first.pair,
        '--display-stamp', first.stamp, '--display-key', first.key,
      ];
    }
    if (!fresh) bindings.reverse();
    return [
      '--origin', relay.url, '--port', '0', '--db', 'posts.db', '--mesh', 'mesh.db',
      ...groups.flatMap(group => ['--neighbor', group.a]), ...bindings.flat(),
      ...(fresh ? [] : ['--store-mode', 'existing']),
    ];
  }

  async function start(mode) {
    signal.throwIfAborted();
    assert.ok(!running);
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      '--allow-fs-read=' + observer, '--import', observer, join(server, 'server.mjs'), ...startArgs(mode),
    ], { cwd, env: {}, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
    const closed = new Promise(resolve => child.once('close', (...args) => resolve(args)));
    running = { child, closed };
    child.on('message', event => {
      if ([0, 1].includes(event?.group) && ['attempts', 'answered'].includes(event.name)) {
        counts[event.group][event.name]++;
      } else unexpected++;
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const ready = once(child.stdout, 'data', { signal: deadline });
    const result = await Promise.race([ready, closed, once(child, 'error')]);
    if (mode === 'swapped' || mode === 'mixed') {
      assert.deepEqual(result, [1, null]);
      running = null;
      return;
    }
    const [line] = result;
    assert.ok(Buffer.isBuffer(line) && line.length <= 128 && line.at(-1) === 10);
    child.stdout.resume();
    relay.routeTo(line.toString().trimEnd());
    relay.offline(false);
  }

  async function stop() {
    if (!running) return;
    const { child, closed } = running;
    running = null;
    relay.offline(true);
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
      assert.equal(unexpected, 0);
    } finally {
      clearTimeout(timeout);
    }
  }

  stack.defer(stop);
  return {
    node: relay.url, start, stop, counts,
    searches: () => relay.report().meshSearches,
  };
}
