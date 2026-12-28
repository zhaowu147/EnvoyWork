import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { exchange } from './clients.mjs';
import { openRelay } from './relay.mjs';
import { isolatedRuntime } from './runtime.mjs';

test('pair catches up in both directions after isolated edits and restart', {
  timeout: 60_000,
}, async t => {
  const { state, core, start } = await isolatedRuntime(t);
  const left = await openRelay(t);
  const right = await openRelay(t);
  const pair = core.pairId(left.url, right.url);
  const { owner, privateKey } = core.createOwner();

  async function boot(name, local, peer) {
    const folder = join(state, name);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const server = await start(t, join(folder, 'directory.sqlite'),
      '--origin', local.url, '--peer', peer.url);
    local.routeTo(server.url);
    return server;
  }

  function post(id, version, text, expiresAt = null) {
    return core.signPost({
      action: 'publish', owner, id, version, pair, text, expiresAt,
      keywords: ['旅行'], audience: 'public', contact: false,
    }, privateKey);
  }

  // Direct loopback HTTP remains available while both public relays are down.
  async function submit(site, input, status = 200) {
    const result = await exchange(site.url, '/v1/submit', { input, status });
    if (status === 409) return assert.deepEqual(result, { error: 'CONFLICT' });
    const { id, version } = input.body;
    assert.deepEqual(result, { owner, id, version, scope: 'local', status: 'stored' });
  }

  async function expectState(site, id, status, record = null) {
    const expected = { status, record, scope: 'local' };
    const deadline = performance.now() + 10_000;
    for (;;) {
      const actual = await exchange(site.url, '/v1/read', { input: { owner, id } });
      if (isDeepStrictEqual(actual, expected)) return;
      if (performance.now() >= deadline) assert.deepEqual(actual, expected);
      await delay(100);
    }
  }

  async function absent(site, term) {
    const result = await exchange(site.url, '/v1/search', { input: { terms: [term] } });
    assert.deepEqual(result, { records: [], cursor: null, scope: 'local' });
  }

  let a = await boot('left', left, right);
  let b = await boot('right', right, left);
  const initial = post('jump', 1, '旧版京都');
  await submit(a, initial);
  await expectState(b, 'jump', 'active', initial);

  left.offline(true);
  right.offline(true);
  // Drain any pre-partition requests and reopen the same two independent stores.
  await Promise.all([a.stop(), b.stop()]);
  a = await boot('left', left, right);
  b = await boot('right', right, left);
  const latest = post('jump', 3, '新版大阪');
  await submit(a, latest, 409);
  await submit(b, post('fork', 1, '分歧北'));
  await submit(a, post('jump', 2, '中间奈良'));
  await submit(b, post('timeout', 1, '过期札幌', Date.now() - 1000));
  await submit(a, post('fork', 1, '分歧南'));
  await submit(a, latest);
  await expectState(b, 'jump', 'active', initial);
  await expectState(a, 'timeout', 'missing');
  await expectState(b, 'timeout', 'expired');

  await b.stop();
  b = await boot('right', right, left);
  const restored = performance.now();
  left.offline(false);
  right.offline(false);
  await Promise.all([
    expectState(b, 'jump', 'active', latest),
    expectState(a, 'timeout', 'expired'),
    expectState(a, 'fork', 'conflict'),
    expectState(b, 'fork', 'conflict'),
  ]);
  t.diagnostic('双向补齐及冲突停用 ' + Math.round(performance.now() - restored) + ' ms');
  for (const site of [a, b]) {
    for (const term of ['分歧', '过期', '旧版', '中间']) await absent(site, term);
  }

  const correction = post('fork', 2, '澄清金泽');
  await submit(b, correction);
  await expectState(a, 'fork', 'active', correction);
  await expectState(b, 'fork', 'active', correction);
  await Promise.all([a.stop(), b.stop()]);
});
