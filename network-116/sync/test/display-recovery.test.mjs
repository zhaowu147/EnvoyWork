import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createDisplayTree, verifyProof } from '../../core/display.mjs';
import { feedItem } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openDisplays } from '../display.mjs';
import { delta, random, source } from './displays-fixture.mjs';

// The schedule and five-second deadlines use controlled clocks. Wait for real
// loopback I/O and SQLite commits against a separate, unmodified deadline.
async function settled(check) {
  const end = process.hrtime.bigint() + 3_000_000_000n;
  while (!check()) {
    assert.ok(process.hrtime.bigint() < end, 'step did not settle');
    await turn();
  }
}

async function fixture(t, stack, count = 1) {
  const initial = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: initial });
  t.mock.method(performance, 'now', () => Date.now() - initial);
  const dir = mkdtempSync(join(tmpdir(), 'ew-recovery-'));
  stack.defer(() => rmSync(dir, { recursive: true, force: true }));
  const { owner, privateKey } = createOwner();
  const sites = [];
  for (let i = 0; i < count; i++) {
    const site = await source(stack);
    const pair = site.pin.pair;
    function publish(id) {
      return signPost({
        action: 'publish', id, version: 1, pair, owner, audience: 'public',
        text: 'synthetic', keywords: [], contact: false, expiresAt: null,
      }, privateKey);
    }
    site.live = publish('live');
    site.old = publish('old');
    const withdrawal = signPost({ action: 'withdraw', id: 'old', version: 2, pair, owner }, privateKey);
    const items = [feedItem(1, 'confirmed', toHead(site.live)), feedItem(2, 'withdrawn', toHead(withdrawal))];
    const tree = createDisplayTree();
    for (const item of items) tree.set(item);
    site.fresh = ({ after }) => ({ data: delta(after, items.slice(after)), root: tree.root() });
    site.respond = site.fresh;
    sites.push(site);
  }

  async function advance(ms) {
    t.mock.timers.tick(ms);
    await turn();
  }

  function start(lifetime, mode = 'create') {
    const display = openDisplays(sites.map(({ pin }, i) => ({ path: join(dir, 'view' + i), pin, mode })));
    lifetime.defer(display.close);
    lifetime.defer(display.start().stop);
    const { stats, proof } = display;
    async function next(ms, polls = 1) {
      const before = stats().polls;
      await advance(ms - 1);
      assert.equal(stats().polls, before, 'unexpected early poll');
      await advance(1);
      assert.equal(stats().polls, before + polls, 'wrong number of scheduled polls');
    }
    function proven(site) {
      return verifyProof(site.pin, site.live, proof(site.live));
    }
    function suspended(site) {
      assert.ok(proof(site.live) === null);
      assert.ok(proof(site.old) === false);
    }
    return { next, stats, proven, suspended };
  }
  return { sites, start, advance };
}

for (const [elapsed, expected] of [[89_999, 5000], [90_000, 30_000]]) {
  test('one outage, elapsed ' + elapsed + ' ms before scheduling the next attempt', async t => {
    await using stack = new AsyncDisposableStack();
    const { sites: [site], start, advance } = await fixture(t, stack);
    const { stats, next, proven, suspended } = start(stack);
    await settled(() => stats().ready === 1);
    const original = proven(site);
    site.respond = () => null;
    let failures = 0;
    // Fail at 0, 1, 3, 7, 12, ..., 82 seconds relative to the first failure.
    for (const delay of [10_000, 1000, 2000, 4000, ...Array(15).fill(5000)]) {
      await next(delay);
      await settled(() => stats().failures === failures + 1);
      failures++;
      suspended(site);
    }
    assert.equal(performance.now(), 92_000);
    const held = Promise.withResolvers();
    site.respond = () => held.promise;
    await next(5000);
    await settled(() => site.calls === failures + 2);
    await advance(elapsed - 87_000);
    held.resolve(null);
    await settled(() => stats().failures === failures + 1);
    for (let i = 0; i < 30; i++) suspended(site);
    assert.equal(stats().polls, failures + 2);
    if (expected === 30_000) {
      await next(30_000);
      await settled(() => stats().failures === failures + 2);
    }
    site.respond = site.fresh;
    await next(expected);
    await settled(() => stats().ready === 1);
    assert.ok(proven(site).at > original.at);
    // Only this full, verified recovery permits a second recent outage.
    site.respond = () => null;
    for (const delay of [10_000, 1000, 2000, 4000, 5000]) {
      const before = stats().failures;
      await next(delay);
      await settled(() => stats().failures === before + 1);
    }
  });
}

test('eight independent groups isolate refusal, invalid or expired pages, a fork and stale prior lease', async t => {
  await using stack = new AsyncDisposableStack();
  const { sites, start } = await fixture(t, stack, 8);
  sites[6].respond = q => ({ ...sites[6].fresh(q), at: Date.now() - 20_000 });
  const { stats, next, proven, suspended } = start(stack);
  await settled(() => stats().ready === 8);
  const healthy = sites[7];
  const first = proven(healthy);
  for (const site of sites.slice(0, 7)) site.respond = () => null;
  let failures = 0;
  for (const delay of [10_000, 1000, 2000]) {
    await next(delay, delay === 10_000 ? 8 : 7);
    failures += 7;
    await settled(() => stats().failures === failures);
    if (delay === 10_000) await settled(() => proven(healthy).at === first.at + 10_000);
  }
  sites[1].respond = () => ({ status: 429 });
  sites[2].respond = () => ({ status: 409 });
  sites[3].respond = () => ({ status: 200 }); // no signed page
  sites[4].respond = q => ({ ...sites[4].fresh(q), root: random(32) });
  sites[5].respond = q => ({ ...sites[5].fresh(q), at: Date.now() - 30_000 });
  await next(4000, 7);
  await settled(() => stats().failures === 28);
  for (const site of sites.slice(0, 7)) suspended(site);
  await next(3000); // healthy idle refresh
  await settled(() => proven(healthy).at > first.at + 10_000);
  sites[0].respond = sites[0].fresh;
  await next(2000); // only the recently disconnected group
  await settled(() => stats().ready === 2);
  assert.equal(proven(sites[0]).tip, 2);
  for (const site of sites.slice(1, 7)) site.respond = () => null;
  await next(3000, 6); // conservative 8 s, even if the next error is network loss
  await settled(() => stats().failures === 34);
  for (const site of sites.slice(1, 7)) suspended(site);
  assert.deepEqual(sites.map(s => s.calls), [6, 6, 6, 6, 6, 6, 6, 3]);
  await next(5000); // only the healthy group at t=30 s
  await settled(() => proven(healthy).at === first.at + 30_000);
  assert.equal(stats().ready, 2);
});

test('intermediate authenticated page keeps the failure count and requires a new verified tail', async t => {
  await using stack = new AsyncDisposableStack();
  const { sites: [site], start } = await fixture(t, stack);
  const { stats, next, proven, suspended } = start(stack);
  await settled(() => stats().ready === 1);
  site.respond = () => null;
  for (const delay of [10_000, 1000, 2000, 4000]) {
    const before = stats().failures;
    await next(delay);
    await settled(() => stats().failures === before + 1);
  }
  const items = Array.from({ length: 33 }, (_, i) => ({
    seq: i + 3, kind: 'pending', token: random(32), fingerprint: null, expiresAt: null,
  }));
  site.respond = ({ after }) => ({ data: delta(after, items.slice(0, 32), 35) });
  await next(5000);
  await settled(() => stats().catchingUp === 1);
  suspended(site);
  site.respond = () => null;
  await next(250);
  await settled(() => stats().failures === 5);
  suspended(site);
  site.respond = q => ({ ...site.fresh(q), data: delta(q.after, items.slice(32)) });
  await next(16_000);
  await settled(() => stats().ready === 1);
  assert.equal(proven(site).tip, 35);
});

test('deadlines use one in-flight request, stop issuing immediately on timeout and recover on a new seal', async t => {
  await using stack = new AsyncDisposableStack();
  const { sites: [site], start, advance } = await fixture(t, stack);
  const { stats, next, proven, suspended } = start(stack);
  await settled(() => stats().ready === 1);
  site.respond = () => undefined;
  let failures = 0;
  for (const delay of [10_000, 1000, 2000, 4000]) {
    await next(delay);
    await settled(() => site.calls === failures + 2);
    await advance(4999);
    assert.equal(stats().failures, failures);
    assert.equal(stats().polls, failures + 2);
    if (!failures) assert.equal(proven(site).tip, 2);
    await advance(1);
    failures++;
    await settled(() => stats().failures === failures);
    suspended(site);
  }
  site.respond = site.fresh;
  await next(5000);
  await settled(() => stats().ready === 1);
  assert.equal(proven(site).tip, 2);
});

test('local socket interruption without an OS code is eligible, repeated reopens are cold and retain vetoes', async t => {
  await using stack = new AsyncDisposableStack();
  const { sites: [site], start } = await fixture(t, stack);
  const requests = channel('http.client.request.start');
  const cut = ({ request }) => {
    if (request.path === '/v9/feed') request.socket.destroy(new Error('closed'));
  };
  {
    await using live = new AsyncDisposableStack();
    const { stats, next, suspended } = start(live);
    await settled(() => stats().ready === 1);
    requests.subscribe(cut);
    stack.defer(() => requests.unsubscribe(cut));
    for (const delay of [10_000, 1000, 2000, 4000, 5000]) {
      const before = stats().failures;
      await next(delay);
      await settled(() => stats().failures === before + 1);
      suspended(site);
    }
  }
  for (let i = 0; i < 2; i++) {
    await using cold = new AsyncDisposableStack();
    const { stats, next, suspended } = start(cold, 'existing');
    await settled(() => stats().failures === 1);
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000]) {
      const before = stats().failures;
      await next(delay);
      await settled(() => stats().failures === before + 1);
      suspended(site);
    }
  }
});
