// CLI and resource lifecycle of the staged server. Signed multi-group reads
// are separately exercised by ops/check-g7.mjs and interop/groups.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner } from '../../core/index.mjs';
import { openRelay } from '../../test/relay.mjs';
import { isolatedRuntime } from '../../test/runtime.mjs';
import { lockDirectory } from '../run.mjs';

const random = size => randomBytes(size).toString('base64url');
function group(root, name, node) {
  const db = join(root, name);
  const pin = { node, pair: random(32), stamp: random(16), key: createOwner().owner };
  const legacy = Object.entries({ db, ...pin }).flatMap(([option, value]) => ['--display-' + option, value]);
  function flags(mode, file = db, binding = pin) {
    return ['--display-group', mode, file, binding.node, binding.pair, binding.stamp, binding.key];
  }
  return { db, legacy, pin, flags };
}

test('G8 adds a group to an existing G7 site, rejects partial startup and releases all stores', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const root = kit.state;
  const entry = await openRelay(t);
  const first = group(root, 'first', (await openRelay(t)).url);
  const second = group(root, 'second', (await openRelay(t)).url);
  const db = join(root, 'posts');
  const mesh = join(root, 'index');
  const mail = join(root, 'mail');
  const base = ['--origin', entry.url, '--mesh', mesh];
  const existing = [...base, '--store-mode', 'existing'];
  const old = first.flags('existing');
  const add = second.flags('create');
  const both = [...old, ...second.flags('existing')];
  const reject = (...args) => kit.rejectStart(db, { extra: [...existing, ...args] });

  // A later, missing required file must not be silently provisioned.
  kit.rejectStart(db, { extra: [...base, ...add, ...old] });
  for (const file of [db, mesh, first.db, second.db]) assert.ok(!existsSync(file));
  const legacy = await kit.start(t, db, ...base, '--mail', mail, ...first.legacy);
  await legacy.stop();
  const original = statSync(first.db);
  const occupied = new URL(entry.url).port;
  kit.rejectStart(db, { extra: [...existing, ...old, ...add], port: occupied });
  // The databases created before listen failed must survive that failure.
  assert.equal(statSync(second.db).mode & 0o777, 0o600);
  reject(...old, ...add);
  reject(...old, ...second.flags('existing', second.db, { ...second.pin, stamp: random(16) }));
  reject(...first.flags('existing', second.db), ...second.flags('existing', first.db));
  reject(...old, ...second.flags('existing', mail));
  const locked = lockDirectory(second.db);
  try {
    reject(...both);
  } finally {
    locked.close();
  }

  // Different arguments can designate the same file. Optional mail must
  // not swallow a collision with the last subscription's lock.
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  reject(...old, ...second.flags('existing', join(alias, 'first')));
  reject(...both, '--mail-mode', 'existing', '--mail', join(alias, 'second'));
  unlinkSync(alias);
  linkSync(second.db, alias);
  reject(...both);
  unlinkSync(alias);
  const denied = join(kit.root, 'outside');
  mkdirSync(denied, { mode: 0o700 });
  reject(...old, ...second.flags('create', join(denied, 'other')));
  assert.ok(!existsSync(join(denied, 'other')));

  const third = group(root, 'third', (await openRelay(t)).url);
  const site = await kit.start(t, db, ...second.flags('existing'), ...existing, ...old, ...third.flags('create'),
    '--mail-mode', 'existing', '--mail', mail);
  assert.equal(statSync(third.db).mode & 0o777, 0o600);
  entry.routeTo(site.url);
  const response = await fetch(entry.url + '/.well-known/envoywork.json', {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const info = await response.json();
  assert.equal(info.display, 1);
  for (const item of [first, second, third]) {
    for (const value of [item.db, ...Object.values(item.pin)]) assert.ok(!JSON.stringify(info).includes(value));
  }
  await site.stop('SIGINT');
  assert.equal(statSync(first.db).ino, original.ino);
  const single = await kit.start(t, db, ...existing, ...first.legacy);
  await single.stop();
});

async function stalledWitness(t) {
  const ready = Promise.withResolvers();
  let calls = 0;
  const server = createServer(request => {
    request.resume();
    calls++;
    ready.resolve(request.method === 'POST' && request.url === '/v9/feed');
    // Deliberately never respond. Each real transport has its own deadline.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return server[Symbol.asyncDispose]();
  });
  return {
    node: 'http://127.0.0.1:' + server.address().port,
    first: ready.promise, calls: () => calls,
  };
}

test('G8 eight stalled groups use one in-flight request each and stop within one deadline',
  { timeout: 20000 }, async t => {
    const kit = await isolatedRuntime(t, { assistant: true });
    const entry = await openRelay(t);
    const sources = await Promise.all(Array.from({ length: 8 }, () => stalledWitness(t)));
    const groups = sources.map(({ node }, i) => group(kit.state, 'group-' + i, node));
    const args = groups.flatMap(item => item.flags('create'));
    const site = await kit.start(t, join(kit.state, 'posts'), '--origin', entry.url,
      '--mesh', join(kit.state, 'index'), ...args);
    const received = await Promise.race([
      Promise.all(sources.map(source => source.first)), delay(3000, null, { ref: false }),
    ]);
    assert.ok(received?.every(Boolean), 'missing concurrent first page');
    const started = performance.now();
    const stopped = site.stop();
    await delay(60);
    for (const { db } of groups) assert.throws(() => lockDirectory(db), { code: 'ERR_SQLITE_ERROR' });
    await stopped;
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < 8000);
    assert.ok(sources.every(source => source.calls() === 1));
    for (const { db } of groups) lockDirectory(db).close();
    t.diagnostic('parallel drain in ' + elapsed + ' ms');
  });
