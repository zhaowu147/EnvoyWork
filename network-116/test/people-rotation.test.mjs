import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exchange, fromGuide, fromHome, fromMcp } from './clients.mjs';
import { isolatedRuntime } from './runtime.mjs';

function query(epoch, reverse = false) {
  const must = reverse ? [['京都'], ['inn', '民宿']] : [['民宿', ' INN '], ['京都']];
  const requestId = [epoch, Date.now(), randomBytes(16).toString('base64url')].join('.');
  return { mode: 'people', requestId, must, limit: 20 };
}

test('100 owners share one rotation across entry points, independent of paging and retries', async t => {
  const { core, state, start } = await isolatedRuntime(t);
  const db = join(state, 'rotation.sqlite');
  const site = await start(t, db);
  const home = await fromHome(site.url);
  const guide = await fromGuide(site.url);
  const mcp = await fromMcp(site.url);
  const { people } = await exchange(site.url, '/');
  assert.equal(people.version, 1);
  assert.deepEqual((await mcp('describe', {})).people, people);

  const posts = new Map();
  for (let i = 0; i < 100; i++) {
    // Keep sustained writes below the gateway's 32 requests per second.
    if (i && i % 20 === 0) await delay(680);
    const { owner, privateKey } = core.createOwner();
    const record = core.signPost({
      owner, id: 'inn', action: 'publish', version: 1, text: '京都民宿',
      keywords: ['旅行'], audience: 'public', contact: false, expiresAt: null,
    }, privateKey);
    assert.equal((await home('submit', record)).status, 'stored');
    posts.set(owner, record);
  }
  assert.equal(posts.size, 100);

  async function batch(call, input) {
    const page = await call('search', input);
    assert.equal(page.mode, 'people');
    assert.equal(page.requestId, input.requestId);
    assert.equal(page.records.length, 20);
    for (const record of page.records) assert.deepEqual(record, posts.get(record.body.owner));
    return page;
  }

  const initial = query(people.epoch);
  const first = await batch(home, initial);
  assert.ok(first.cursor);
  const retry = { ...initial, must: query(people.epoch, true).must };
  assert.deepEqual(await batch(mcp, retry), first);
  const continuation = { ...initial, cursor: first.cursor };
  const next = await batch(guide, continuation);
  const owners = page => page.records.map(record => record.body.owner);
  assert.equal(new Set([...owners(first), ...owners(next)]).size, 40);
  const legacy = await home('search', { terms: ['京都'], limit: 5 });
  assert.equal(legacy.records.length, 5);
  assert.ok(!('mode' in legacy));

  const rest = await Promise.all([guide, mcp, home, guide].map((call, index) =>
    batch(call, query(people.epoch, index % 2 === 0))));
  assert.deepEqual(new Set([first, ...rest].flatMap(owners)), new Set(posts.keys()));
  assert.deepEqual(await batch(mcp, continuation), next);
  assert.deepEqual(await batch(guide, initial), first);

  await site.stop();
  const reopened = await start(t, db);
  const client = await fromHome(reopened.url);
  const { people: current } = await exchange(reopened.url, '/');
  assert.notEqual(current.epoch, people.epoch);
  await client('search', initial, 'INVALID_INPUT');
  await client('search', continuation, 'INVALID_INPUT');
  await batch(client, query(current.epoch));
  await reopened.stop();
});
