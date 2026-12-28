import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { feedItem, feedKey } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { observeWitness } from '../../transport/witness.mjs';
import { openStore } from '../../witness/store.mjs';
import { openFeedReplica } from '../feed.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

function launch(stack, folder, ...args) {
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + folder,
    '--allow-fs-write=' + folder, ...args,
  ], { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const done = once(child, 'exit');
  const terminate = setTimeout(() => child.kill('SIGKILL'), 15_000);
  stack.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await done;
    clearTimeout(terminate);
  });
  return {
    async report() {
      const row = await lines.next();
      assert.ok(!row.done);
      return JSON.parse(row.value);
    },
    async stop() {
      child.kill('SIGTERM');
      assert.deepEqual(await done, [0, null]);
    },
  };
}

test('operator CLI backs off, catches up from real W, releases the file and checks the final withdrawal', async () => {
  await using stack = new AsyncDisposableStack();
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'ew-feed-cli-')));
  stack.defer(() => rmSync(temp, { recursive: true, force: true }));
  const sourceDir = join(temp, 'witness');
  const subscriberDir = join(temp, 'subscription');
  for (const dir of [sourceDir, subscriberDir]) mkdirSync(dir, { mode: 0o700 });
  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));

  const node = 'http://127.0.0.1:' + port;
  const a = 'http://127.0.0.1:1';
  const b = 'http://127.0.0.1:2';
  const signing = generateKeyPairSync('ed25519').privateKey;
  const key = feedKey(signing);
  const keyFile = join(sourceDir, 'synthetic.pem');
  writeFileSync(keyFile, signing.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const source = join(sourceDir, 'source.db');
  const store = openStore({ path: source, mode: 'create', node, a, b, feedKey: key });
  const { pair, stamp } = store;
  const pin = { node, pair, stamp, key };
  const { owner, privateKey } = createOwner();
  const subject = { pair, owner, id: 'sample' };
  const head = toHead(signPost({
    ...subject, version: 1, action: 'publish', text: 'sample', keywords: [],
    contact: false, audience: 'public', expiresAt: null,
  }, privateKey));
  const withdraw = id => toHead(signPost({ pair, owner, id, action: 'withdraw', version: 2 }, privateKey));
  try {
    store.reconcile(subject, 0, [head, head]);
    for (let i = 0; i < 32; i++) store.observe(withdraw('other' + i));
  } finally {
    store.close();
  }
  const path = join(subscriberDir, 'replica.db');
  const run = mode => launch(stack, subscriberDir, 'sync/feed-run.mjs', '--db', path, '--mode', mode,
    '--node', node, '--pair', pair, '--stamp', stamp, '--key', key);
  const subscriber = run('create');
  const retry = await subscriber.report();
  assert.deepEqual([retry.ready, retry.failures, retry.wait], [false, 1, 1000]);
  const witness = launch(stack, sourceDir, 'witness/server.mjs', '--db', source, '--mode', 'existing',
    '--origin', node, '--a', a, '--b', b, '--port', String(port), '--feed-key', keyFile);
  assert.ok((await witness.report()).stamp === stamp);
  const partial = await subscriber.report();
  assert.deepEqual([partial.after, partial.tip, partial.ready, partial.wait], [32, 33, false, 250]);
  const current = await subscriber.report();
  assert.deepEqual([current.after, current.tip, current.ready, current.wait], [33, 33, true, 10_000]);
  assert.deepEqual(Object.keys(current).sort(), ['after', 'failures', 'ready', 'tip', 'until', 'wait']);
  await subscriber.stop();

  const replica = openFeedReplica({ path, mode: 'existing', pin });
  const { token } = feedItem(1, 'confirmed', head);
  try {
    assert.ok(!replica.status().ready && replica.lookup(token) === null);
    await replica.step();
    assert.ok(replica.lookup(token)?.seq === 1);
  } finally {
    replica.close();
  }
  await observeWitness({ node, stamp }, withdraw(subject.id));
  const restarted = run('existing');
  const last = await restarted.report();
  assert.deepEqual([last.after, last.tip, last.ready], [34, 34, true]);
  await restarted.stop();
  const final = openFeedReplica({ path, mode: 'existing', pin });
  try {
    assert.ok((await final.step()).ready && final.lookup(token) === null);
  } finally {
    final.close();
  }
  await witness.stop();
});
