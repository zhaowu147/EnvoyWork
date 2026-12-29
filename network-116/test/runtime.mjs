import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSISTANT_FILES, FILES } from '../ops/files.mjs';

const packager = new URL('../ops/package.mjs', import.meta.url);
const deadline = 8_000;

const sharedPath = /^core\/(?:(?:index|people|hpke|mail|wire|mesh)\.mjs|(?:pair|people|signing|mail|mesh)\.md)$/;
const serverPath = /^(?:README\.md|server\.mjs|package\.json|directory\/(?:mesh|rotation)\.md|(?:sync|mailbox|mesh)\/README\.md|ops\/run\.mjs|(?:directory|gateway|sync|mailbox|mesh)\/[a-z-]+\.mjs)$/;
const assistantPath = /^assistant\/(?:README\.md|index\.mjs|(?:connection|host|finder|publisher|pair|people|chat|postbox|mesh)\/(?:[a-z-]+\.mjs|README\.md))$/;
// Keep G4 additions exact. Neither package gains a general transport tree,
// and clients cannot include the witness database or listener.
const witnessShared = new Set(['core/witness.md', 'core/witness.mjs', 'transport/witness.mjs']);
const displayShared = new Set(['core/display.md', 'core/display.mjs']);
const portableShared = new Set(['core/portable.md', 'core/portable.mjs']);
const portableClient = new Set(['assistant/portable/README.md', 'assistant/portable/index.mjs']);
const witnessService = new Set([
  'witness/README.md', 'witness/server.mjs', 'witness/service.mjs', 'witness/store.mjs',
  // G6 is operator-only, including its protocol and documentation.
  'core/feed.md', 'core/feed.mjs', 'transport/feed.mjs',
  'sync/feed-replica.md', 'sync/feed-run.mjs', 'sync/feed-store.mjs', 'sync/feed.mjs',
  'witness/feed-http.md', 'witness/feed-http.mjs', 'witness/feed-store.md', 'witness/feed-store.mjs',
]);

function invoke(root, args, expected = 0) {
  const child = spawnSync(process.execPath, [fileURLToPath(packager), ...args], {
    cwd: root, env: {}, encoding: 'utf8', timeout: deadline,
  });
  assert.equal(child.status, expected, child.stderr);
  return child.stdout;
}

function stage(root, role) {
  const assistant = role === 'assistant';
  const approved = assistant ? ASSISTANT_FILES : FILES;
  const run = (...args) => invoke(root, assistant ? ['--assistant', ...args] : args);
  const runtime = join(root, role);
  const archive = runtime + '.tar';
  run('pack', archive);
  run('pack', archive + '.again');
  assert.ok(readFileSync(archive).equals(readFileSync(archive + '.again')));
  run('verify', archive);
  run('stage', archive, runtime);

  const entries = readdirSync(runtime, { recursive: true, withFileTypes: true });
  const files = entries.filter(file => !file.isDirectory()).map(file => {
    assert.ok(file.isFile());
    return join(file.parentPath, file.name).slice(runtime.length + 1).split(sep).join('/');
  }).sort();
  assert.deepEqual(files, [...approved, 'SHA256SUMS'].sort());
  const lines = [];
  for (const file of approved.toSorted()) {
    if (!sharedPath.test(file) && !witnessShared.has(file) && !displayShared.has(file)
        && !portableShared.has(file) && !(assistant ? portableClient : witnessService).has(file)) {
      assert.match(file, assistant ? assistantPath : serverPath);
    }
    assert.doesNotMatch(file, /test|fixture|secret|sample|backup|measure/);
    const bytes = readFileSync(join(runtime, file));
    if (file.endsWith('.md')) {
      for (const [, href] of bytes.toString('utf8').matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const target = href.split('#')[0];
        // External standards citations are not runtime paths. Never follow them.
        if (file === 'core/mail.md' && target === 'https://www.rfc-editor.org/rfc/rfc9180.html') continue;
        if (target) {
          assert.ok(!posix.isAbsolute(target) && approved.includes(posix.join(posix.dirname(file), target)),
            'link outside release in ' + file);
        }
      }
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    lines.push(digest + '  ' + file + '\n');
  }
  assert.equal(readFileSync(join(runtime, 'SHA256SUMS'), 'utf8'), lines.join(''));
  assert.equal(run('manifest'), lines.join(''));
  return runtime;
}

export function database(kit, name) {
  const folder = join(kit.state, name);
  mkdirSync(folder, { mode: 0o700 });
  return join(folder, 'directory.sqlite');
}

// Keep both public origins reserved while restarting the backends. Only the
// owning process is granted access to each database's private parent directory.
export async function boot(t, kit, site, peer, db, ...extra) {
  const server = await kit.start(t, db, '--origin', site.url, '--peer', peer.url, ...extra);
  site.routeTo(server.url);
  site.offline(false);
  return async (signal = 'SIGTERM') => {
    site.offline(true);
    await server.stop(signal);
  };
}

export async function isolatedRuntime(t, { assistant = false } = {}) {
  // macOS may present /var as an alias for /private/var. The ESM loader
  // checks the resolved path against the process's read permissions.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-isolated-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = stage(root, 'server');
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  const client = assistant ? stage(root, 'assistant') : undefined;
  if (assistant) {
    invoke(root, ['--assistant', 'verify', runtime + '.tar'], 1);
    invoke(root, ['verify', client + '.tar'], 1);
  }

  function invocation(db, extra, port = '0') {
    const folder = dirname(db);
    assert.ok(folder === state || folder.startsWith(state + sep));
    const args = [
      '--permission', '--allow-fs-read=' + runtime,
      '--allow-fs-read=' + folder, '--allow-fs-write=' + folder,
      'server.mjs', '--db', db, '--port', port, ...extra,
    ];
    // No inherited credentials, NODE_OPTIONS, module paths or proxy configuration.
    const options = { cwd: runtime, env: {}, stdio: ['ignore', 'pipe', 'pipe'] };
    return { args, options };
  }

  function rejectStart(db, { extra = [], port } = {}) {
    const { args, options } = invocation(db, extra, port);
    const result = spawnSync(process.execPath, args, { ...options, encoding: 'utf8', timeout: deadline });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /SERVICE_UNAVAILABLE/);
    assert.ok(!result.stderr.includes(root));
    for (const option of extra) assert.ok(!result.stderr.includes(option));
  }

  function start(test, db, ...extra) {
    return startAt(test, db, '0', ...extra);
  }

  // A stopped test process may hand its temporary loopback origin to
  // another version. Keep the same data grants and startup checks.
  async function startAt(test, db, port, ...extra) {
    assert.ok(port === '0' || (/^[1-9][0-9]{3,4}$/.test(port) && +port >= 1024 && +port <= 65535));
    const { args, options } = invocation(db, extra, port);
    const child = spawn(process.execPath, args, options);
    const ready = Promise.withResolvers();
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('\n')) ready.resolve(stdout.trim());
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const timer = setTimeout(() => ready.reject(new Error('startup timeout')), deadline);
    test.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    });
    let url;
    try {
      url = await Promise.race([
        ready.promise,
        closed.then(() => { throw new Error('startup failed: ' + stderr); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
    if (port !== '0') assert.equal(url, 'http://127.0.0.1:' + port);

    async function stop(signal = 'SIGTERM') {
      assert.ok(child.kill(signal));
      const timeout = setTimeout(() => child.kill('SIGKILL'), deadline);
      try {
        const expected = signal === 'SIGKILL' ? [null, signal] : [0, null];
        assert.deepEqual(await closed, expected);
        assert.equal(stdout, url + '\n');
        assert.doesNotMatch(stderr, /ew1:|京都|大阪|民宿|privateKey|signature/);
        assert.ok(!stderr.includes(root));
      } finally {
        clearTimeout(timeout);
      }
    }
    return { url, stop };
  }

  if (assistant) return { root, client, state, start, startAt, rejectStart };
  const core = await import(pathToFileURL(join(runtime, 'core/index.mjs')).href);
  return { core, state, start, rejectStart };
}
