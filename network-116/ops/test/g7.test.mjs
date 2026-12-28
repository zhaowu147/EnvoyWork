// Exercise the shipped CLI with only its own data directory and read-only
// code. The full signed W, publication and withdrawal run is interop/display.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, linkSync, mkdirSync, renameSync, statSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, pairId } from '../../core/index.mjs';
import { openRelay } from '../../test/relay.mjs';
import { isolatedRuntime } from '../../test/runtime.mjs';
import { lockDirectory } from '../run.mjs';

const randomStamp = () => randomBytes(16).toString('base64url');
const existing = ['--store-mode', 'existing'];

async function fixture(t, node) {
  const kit = await isolatedRuntime(t, { assistant: true });
  const entry = await openRelay(t);
  const db = join(kit.state, 'site');
  const mesh = join(kit.state, 'mesh');
  const path = join(kit.state, 'display');
  const base = ['--origin', entry.url, '--mesh', mesh];
  const pin = { node, pair: pairId(entry.url, node), stamp: randomStamp(), key: createOwner().owner };
  function display(overrides = {}) {
    const flags = Object.entries({ db: path, ...pin, ...overrides });
    return flags.flatMap(([name, value]) => ['--display-' + name, value]);
  }
  async function start(...extra) {
    const site = await kit.start(t, db, ...base, ...extra);
    entry.routeTo(site.url);
    return site.stop;
  }
  const reject = (...extra) => kit.rejectStart(db, { extra: [...base, ...extra] });
  return { kit, entry, db, path, base, display, start, reject };
}

test('G7 fresh, exclusive and existing stores keep independent paths and the original pin', async t => {
  const unavailable = await openRelay(t);
  const { kit, db, path, base, display, start, reject } = await fixture(t, unavailable.url);
  // The data grant does not extend to the package's other siblings.
  const denied = join(kit.root, 'not-granted', 'display');
  mkdirSync(join(kit.root, 'not-granted'), { mode: 0o700 });
  reject(...display({ db: denied }));
  assert.ok(!existsSync(denied) && !existsSync(db));

  const mail = join(kit.state, 'mail');
  const reopen = [...existing, '--mail', mail, '--mail-mode', 'existing'];
  const stop = await start(...display(), '--mail', mail);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await stop();
  reject(...display()); // No overwrite in create mode.
  for (const override of [
    { key: createOwner().owner }, { stamp: randomStamp() }, { node: (await openRelay(t)).url },
    { pair: randomBytes(32).toString('base64url') },
  ]) reject(...reopen, ...display(override));

  const copy = path + '.saved';
  renameSync(path, copy);
  reject(...reopen, ...display());
  assert.ok(!existsSync(path));
  symlinkSync(copy, path);
  reject(...reopen, ...display());
  unlinkSync(path);
  linkSync(copy, path);
  reject(...reopen, ...display());
  unlinkSync(path);
  renameSync(copy, path);
  chmodSync(path, 0o644);
  reject(...reopen, ...display());
  chmodSync(path, 0o600);
  const lock = lockDirectory(path);
  try {
    reject(...reopen, ...display());
  } finally {
    lock.close();
  }
  // Optional mail failure must not hide a configuration alias via a parent.
  const alias = join(kit.state, 'alias');
  symlinkSync(kit.state, alias);
  reject(...existing, ...display(), '--mail', join(alias, 'display'), '--mail-mode', 'existing');
  unlinkSync(alias);

  // A failed bind must release every store without invalidating the pin.
  kit.rejectStart(db, {
    extra: [...base, ...reopen, ...display()], port: new URL(unavailable.url).port,
  });
  const restored = await start(...reopen, ...display());
  await restored('SIGINT');
});

test('G7 subscribes only after listen, never on search, and drains the pending page on TERM',
  { timeout: 18000 }, async t => {
    const first = Promise.withResolvers();
    let count = 0;
    const witness = createServer((request, response) => {
      count++;
      request.resume();
      first.resolve({ request, response });
    });
    witness.listen(0, '127.0.0.1');
    await once(witness, 'listening');
    t.after(() => {
      witness.closeAllConnections();
      return witness[Symbol.asyncDispose]();
    });
    const node = 'http://127.0.0.1:' + witness.address().port;
    const { entry, path, display, start } = await fixture(t, node);
    async function call(route, input) {
      const result = await fetch(entry.url + route, {
        method: input ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'Content-Type': 'application/json' }, body: input && JSON.stringify(input),
      });
      assert.equal(result.status, 200);
      return result.json();
    }
    const manifest = '/.well-known/envoywork.json';
    const plain = await start();
    assert.equal((await call(manifest)).display, undefined);
    await plain();
    assert.ok(!existsSync(path) && !existsSync(path + '.116-lock'));
    assert.equal(count, 0);

    const stop = await start(...display());
    const { request, response } = await Promise.race([
      first.promise, delay(3000, null, { ref: false }).then(() => assert.fail('missing background poll')),
    ]);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v9/feed');
    assert.equal((await call(manifest)).display, 1);
    const query = { terms: ['sample'] };
    const original = await call('/v6/search', query);
    assert.deepEqual(original, { scope: 'local', records: [], cursor: null });
    const requested = await call('/v6/search', { ...query, display: 1 });
    assert.deepEqual(requested, { ...original, proofs: [] });
    const stopped = stop();
    await delay(80);
    assert.ok(!response.destroyed);
    assert.throws(() => lockDirectory(path), { code: 'ERR_SQLITE_ERROR' });
    response.writeHead(503).end();
    await stopped;
    assert.equal(count, 1);
    lockDirectory(path).close();
  });
