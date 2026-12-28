import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILES, ASSISTANT_FILES } from '../../../ops/files.mjs';

const transport = 'transport/witness.mjs';
const feedTransport = 'transport/feed.mjs';
const witness = ['witness/README.md', 'witness/server.mjs', 'witness/service.mjs', 'witness/store.mjs'];
const feed = [
  'core/feed.md', 'core/feed.mjs',
  'sync/feed-replica.md', 'sync/feed-run.mjs', 'sync/feed-store.mjs', 'sync/feed.mjs',
  feedTransport,
  'witness/feed-http.md', 'witness/feed-http.mjs', 'witness/feed-store.md', 'witness/feed-store.mjs',
];
const feedPath = name => /(^|\/)feed[.-]/.test(name);
const shared = name => !feedPath(name) && (name.startsWith('core/') || name === 'package.json'
  || name === transport || (name.endsWith('.md') && !name.startsWith('witness/') && !name.startsWith('transport/')));

test('server and assistant ship only their own runtime modules plus common files', () => {
  for (const name of FILES) {
    assert.ok(shared(name) || name === 'server.mjs' || witness.includes(name) || feed.includes(name)
      || /^(directory|gateway|mailbox|mesh|ops|sync)\//.test(name), name);
  }
  for (const name of ASSISTANT_FILES) assert.ok(shared(name) || name.startsWith('assistant/'), name);
  for (const name of FILES) if (ASSISTANT_FILES.includes(name)) assert.ok(shared(name), name);
});

test('G6 subscription protocol, transport and state remain operator-only', () => {
  assert.deepEqual(FILES.filter(feedPath), feed);
  assert.deepEqual(ASSISTANT_FILES.filter(feedPath), []);
});

test('G7 shares only the public display proof protocol and its documentation', () => {
  const displayPath = name => /(^|\/)display[.-]/.test(name);
  const common = ['core/display.md', 'core/display.mjs'];
  assert.deepEqual(FILES.filter(displayPath), [...common, 'sync/display.mjs']);
  assert.deepEqual(ASSISTANT_FILES.filter(displayPath), ['assistant/mesh/display.mjs', ...common]);
});

test('G4 shares only the witness client and its protocol, keeping the witness service server-side', () => {
  for (const name of [transport, 'core/witness.mjs', 'core/witness.md']) {
    assert.ok(FILES.includes(name) && ASSISTANT_FILES.includes(name));
  }
  for (const name of [...witness, 'directory/guard.mjs', 'gateway/witness.mjs', 'sync/backfill.mjs']) {
    assert.ok(FILES.includes(name) && !ASSISTANT_FILES.includes(name));
  }
  assert.ok(ASSISTANT_FILES.includes('assistant/mesh/witness.mjs') && !FILES.includes('assistant/mesh/witness.mjs'));
});

test('static dependencies stay inside each package and preserve injection boundaries', () => {
  const reader = fileURLToPath(new URL('./dependencies.mjs', import.meta.url));
  const modules = JSON.parse(execFileSync(process.execPath, [
    '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', reader,
  ], { env: {}, timeout: 5_000 }));
  for (const files of [FILES, ASSISTANT_FILES]) {
    for (const from of files.filter(name => name.endsWith('.mjs'))) {
      const core = from.startsWith('core/');
      const gateway = from.startsWith('gateway/');
      for (const specifier of modules[from]) {
        const edge = from + ' -> ' + specifier;
        if (isBuiltin(specifier)) {
          if (core) assert.ok(['node:crypto', 'node:util', 'node:net'].includes(specifier), edge);
          // G5 phase timing is local to the approved witness transport.
          if (specifier.replace(/^node:/, '') === 'diagnostics_channel') assert.equal(from, transport, edge);
          if (from === transport) {
            assert.ok(['node:http', 'node:https', 'node:diagnostics_channel'].includes(specifier), edge);
          }
          if (from === feedTransport) {
            assert.ok(['node:crypto', 'node:http', 'node:https'].includes(specifier), edge);
          }
          if (from === 'sync/display.mjs') {
            assert.ok(['node:crypto', 'node:timers/promises'].includes(specifier), edge);
          }
          if (gateway) assert.ok(!['node:sqlite', 'sqlite'].includes(specifier), edge);
          continue;
        }
        assert.ok(specifier.startsWith('./') || specifier.startsWith('../'), edge);
        const base = new URL('../../../', import.meta.url);
        const resolved = new URL(specifier, new URL(from, base));
        assert.ok(resolved.href.startsWith(base.href), edge);
        const target = resolved.href.slice(base.href.length);
        assert.ok(files.includes(target), edge);
        if (core || from === transport || from === feedTransport) assert.ok(target.startsWith('core/'), edge);
        if (from.startsWith('sync/feed')) {
          assert.ok(target.startsWith('core/') || target === feedTransport || target.startsWith('sync/feed'), edge);
        }
        if (from === 'sync/display.mjs') {
          assert.ok(['core/display.mjs', 'core/index.mjs', 'sync/feed.mjs', 'sync/feed-store.mjs'].includes(target), edge);
        }
        if (from.startsWith('witness/feed')) assert.ok(target.startsWith('core/'), edge);
        if (gateway) assert.ok(target.startsWith('gateway/') || target.startsWith('core/'), edge);
      }
    }
  }
});
