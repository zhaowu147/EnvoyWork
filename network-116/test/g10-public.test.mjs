// Package-level timing contract. No clock patches, query extensions or access
// to an identity store. The four anonymous readers run with Node permissions.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { operate } from './actors.mjs';
import { delayedSite, lag } from './g10-delay.mjs';
import { openRelay } from './relay.mjs';
import { boot, database, isolatedRuntime } from './runtime.mjs';

const key = ({ body: { owner, id } }) => ({ owner, id });
const load = (kit, file) => import(pathToFileURL(join(kit.client, file)).href);

function published(core, id, text, pair) {
  const { owner, privateKey } = core.createOwner();
  return core.signPost({
    action: 'publish', owner, id, version: 1, text, keywords: [],
    audience: 'public', contact: false, expiresAt: null, ...(pair ? { pair } : {}),
  }, privateKey);
}

async function copied(peer, record) {
  const until = performance.now() + 8_000;
  while (performance.now() < until) {
    const reply = await peer.read(key(record));
    if (reply.status === 'active' && isDeepStrictEqual(reply.record, record)) return;
    await delay(60);
  }
  assert.fail('pair did not converge');
}

function found(page, record, scope) {
  assert.equal(page.status, 'found');
  assert.equal(page.scope, scope);
  assert.equal(page.evidence.length, 1);
  assert.ok(isDeepStrictEqual(page.records, [record]), 'wrong signed result');
}

test('G10 packaged HTTP and MCP readers can outwait direct calls without extending checks or writes',
  { timeout: 35_000 }, async t => {
    const kit = await isolatedRuntime(t, { assistant: true });
    const api = await load(kit, 'assistant/index.mjs');
    const core = await load(kit, 'core/index.mjs');
    assert.ok(!('callWithDeadline' in api) && !('withDeadline' in api));

    const single = await delayedSite(t, kit, database(kit, 'single'));
    const b = await openRelay(t);
    const a = await delayedSite(t, kit, database(kit, 'a'), b);
    const stopB = await boot(t, kit, b, a, database(kit, 'b'), '--batch-read', 'on');
    try {
      const local = await api.connect(single.url);
      const left = await api.connectPairNode(a.url + '/mcp');
      const right = await api.connectPairNode(b.url);
      const post = published(core, 'post', 'delayed instant continuation');
      const other = published(core, 'other', 'continuation');
      const pairPost = published(core, 'post', 'delayed instant', left.pair);
      const slow = published(core, 'slowread', 'check');
      const write = published(core, 'receipt', 'separate');
      for (const record of [post, slow, other]) assert.equal((await local.submit(record)).status, 'stored');
      assert.equal((await left.submit(pairPost)).status, 'stored');
      await copied(right, pairPost);

      const lookup = api.createFinder({ channel: local });
      const before = b.report();
      await assert.rejects(api.connectPair(a.url, { allowPeer: () => false }), { code: 'FORBIDDEN' });
      assert.equal(b.report().entries, before.entries);
      await assert.rejects(api.connect(a.url), { code: 'UNSUPPORTED_VERSION' });
      await assert.rejects(api.connectPairNode(single.url), { code: 'UNSUPPORTED_VERSION' });
      assert.throws(() => api.createFinder({ channel: left }), { code: 'INVALID_INPUT' });
      const extra = { terms: ['instant'], deadline: 8_000 };
      await assert.rejects(lookup.find(extra), { code: 'INVALID_INPUT' });
      await assert.rejects(local.search(extra), { code: 'INVALID_INPUT' });
      await assert.rejects(local.search({
        mode: 'people', must: [['instant']], requestId: api.newPeopleRequest(right.peopleEpoch),
      }), { code: 'INVALID_INPUT' });
      assert.equal(single.counts.searches, 0);
      assert.equal(single.counts.people, 0);
      const next = { terms: ['continuation'], limit: 1 };
      const first = await lookup.find(next);
      assert.ok(first.status === 'partial' && first.cursor && first.records.length === 1);
      const remaining = [post, other].filter(item => !isDeepStrictEqual(first.records[0], item));
      assert.equal(remaining.length, 1);
      await assert.rejects(lookup.find({ terms: ['instant'], cursor: first.cursor }), { code: 'INVALID_INPUT' });
      assert.equal(single.counts.searches, 1);

      const times = {};
      async function timed(label, action) {
        const start = performance.now();
        const result = await action();
        times[label] = Math.round(performance.now() - start);
        return result;
      }
      async function reader(label, site, path, action, expected) {
        const peer = site === a ? b.url : undefined;
        const query = action === 'find' ? { terms: ['delayed'] } : { must: [['delayed']] };
        const reply = await timed(label, () => operate(kit, { entry: site.url + path, peer, action, query }));
        assert.equal(reply.error, undefined);
        found(reply.result, expected, peer ? 'pair' : 'local');
        assert.ok(times[label] >= lag - 100, 'response arrived before release');
      }
      async function direct(label, action) {
        await timed(label, () => assert.rejects(action(), { code: 'UNAVAILABLE' }));
        assert.ok(times[label] >= 4_600 && times[label] < lag, 'direct transport deadline changed');
      }
      const query = { terms: ['delayed'] };
      const results = await Promise.allSettled([
        reader('singlePost', single, '/', 'find', post),
        reader('singlePeople', single, '/mcp', 'people', post),
        reader('pairPost', a, '/mcp', 'find', pairPost),
        reader('pairPeople', a, '/agent/v1/SKILL.md', 'people', pairPost),
        // The public method ignores an extra positional deadline.
        direct('directHTTP', () => local.search(query, performance.now() + 8_000)),
        direct('directMCP', () => left.search(query)),
        direct('directRead', () => local.read(key(slow))),
        direct('directSubmit', () => local.submit(write)),
        direct('handshake', () => api.connect(single.url + '/agent/v1/SKILL.md')),
        timed('continuation', () => lookup.find({ ...next, cursor: first.cursor })),
        timed('verify', () => lookup.find({ terms: ['check'] })),
        timed('fast', () => lookup.find({ terms: ['instant'] })),
      ]);
      t.diagnostic(JSON.stringify({ elapsedMs: times }));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      const [{ value: last }, { value: unverified }, { value: quick }] = results.slice(-3);
      found(last, remaining[0], 'local');
      assert.ok(times.continuation >= lag - 100);
      assert.equal(unverified.status, 'unavailable');
      assert.equal(unverified.records.length, 0);
      assert.ok(times.verify >= 2_600 && times.verify < 4_200);
      found(quick, post, 'local');
      assert.ok(times.fast < 2_000);
      assert.deepEqual(single.counts, {
        searches: 6, people: 1, reads: 7, submits: 4, delayed: 8, unexpected: 0,
      });
      assert.deepEqual(a.counts, {
        searches: 2, people: 1, reads: 2, submits: 1, delayed: 3, unexpected: 0,
      });
      assert.equal(b.report().searches, 0);
      assert.equal(b.report().reads - before.reads, 2);

      // Timeout is ambiguous. Verify once with the original key, never resubmit.
      const receipt = await local.read(key(write));
      assert.equal(receipt.status, 'active');
      assert.ok(isDeepStrictEqual(receipt.record, write));
      assert.equal(single.counts.submits, 4);
      found(await lookup.find({ terms: ['instant'] }), post, 'local');
      assert.equal(unverified.records.length, 0);
    } finally {
      await Promise.all([stopB(), a.stop(), single.stop()]);
    }
  });
