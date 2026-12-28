import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { callWithDeadline } from '../../finder/index.mjs';
import { sites } from '../../mesh/test/sites.mjs';
import { connect, connectMeshNode } from '../index.mjs';
import { fixture, json, sample } from './local.mjs';

const unavailable = { code: 'UNAVAILABLE' };
const capacity = { code: 'CAPACITY' };
const query = { terms: ['synthetic'] };
const empty = { scope: 'local', records: [], cursor: null };

// Only the response is held. The gateway and its SQLite stores still
// perform their normal checks and count each operation that reaches them.
function hold(res, schedule) {
  const end = res.end.bind(res);
  res.end = (...args) => {
    schedule(() => end(...args));
    return res;
  };
}

function slow(_request, res) {
  hold(res, release => {
    const timer = setTimeout(release, 5900);
    res.once('close', () => clearTimeout(timer));
  });
}

test('HTTP and MCP spend the search balance past five seconds, but reads and direct actions keep their caps',
  { timeout: 10_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const [site, renewal] = await sites(t, [{ peer: 1, batchRead: true }, { peer: 0 }]);
    const stale = await connectMeshNode(renewal.node + '/mcp');
    t.mock.timers.tick(300_001);
    const channels = await Promise.all(['/', '/mcp'].map(route => connectMeshNode(site.node + route)));
    const key = sample().key;
    const before = site.requests;
    site.server.prependListener('request', slow);
    renewal.server.prependOnceListener('request', slow);
    const start = performance.now();
    const deadline = start + 8000;
    async function rejected(promise, cap) {
      await assert.rejects(promise, unavailable);
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= cap - 100 && elapsed < cap + 850, 'wrong action cutoff');
    }
    const jobs = channels.flatMap(channel => [
      callWithDeadline(channel, 'search', query, deadline),
      callWithDeadline(channel, 'meshSearch', query, deadline),
      rejected(callWithDeadline(channel, 'read', key, deadline), 3000),
      rejected(callWithDeadline(channel, 'readBatch', { keys: [key] }, deadline), 3000),
      rejected(channel.search(query, deadline), 5000), // extra arguments are ignored
      rejected(callWithDeadline(channel, 'meshSearch', query, Infinity), 5000),
      rejected(channel.read(key, 0), 5000),
      rejected(channel.readBatch({ keys: [key] }, 0), 5000),
    ]);
    jobs.push(callWithDeadline(stale, 'meshSearch', query, deadline));
    const pages = await Promise.all(jobs);
    assert.deepEqual(pages.filter(Boolean), Array(5).fill(empty));
    assert.ok(performance.now() - start >= 5800);
    assert.equal(site.requests - before, 16);
    assert.equal(site.reads, 8);
    assert.equal(renewal.searches, 1);
    assert.equal(renewal.requests, 9); // initial MCP, one renewal, one search
    site.server.off('request', slow);
    for (const channel of channels) {
      assert.deepEqual(await channel.search(query), empty);
      assert.equal((await channel.read(key)).status, 'missing');
    }
  });

for (const route of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  test('expired read and batch never dispatch after a shared refresh on ' + route, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const [site] = await sites(t, [{ peer: 1, batchRead: true }, { peer: 0 }]);
    const channel = await connectMeshNode(site.node + route);
    const opening = site.requests;
    t.mock.timers.tick(300_001);
    const held = Promise.withResolvers();
    site.server.prependOnceListener('request', (_req, res) => hold(res, held.resolve));
    const key = sample().key;
    const deadline = performance.now() + 300;
    const read = callWithDeadline(channel, 'read', key, deadline);
    const batch = callWithDeadline(channel, 'readBatch', { keys: [key] }, deadline);
    const search = channel.search(query);
    await Promise.all([assert.rejects(read, unavailable), assert.rejects(batch, unavailable)]);
    assert.equal(site.requests, opening + 1);
    (await held.promise)();
    assert.deepEqual(await search, empty);
    assert.equal(site.requests, 2 * opening + 1);
    assert.equal(site.reads, 0);
    assert.equal((await channel.readBatch({ keys: [key] })).items[0].status, 'missing');
    assert.equal(site.reads, 1);
  });
}

test('a delayed timer cannot authorize a new dispatch or accept a late response', async t => {
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    elapsed += 2000;
    json(res, empty);
  });
  const channel = await connect(node);
  await nextTurn();
  const search = () => callWithDeadline(channel, 'search', query, performance.now() + 1000);
  const beforeReuse = search();
  elapsed += 2000; // while yielding to a possible FIN on the idle connection
  await assert.rejects(beforeReuse, unavailable);
  assert.equal(calls.length, 1);
  await assert.rejects(search(), unavailable);
  assert.deepEqual(calls.map(call => call.path), ['/', '/v1/search']);
  assert.deepEqual(calls[1].data, query);
});

test('32 stalled bodies keep their slots, abort without replays and permit an explicit new request',
  { timeout: 4000 }, async t => {
    const full = Promise.withResolvers();
    const closed = [];
    const { node, calls } = await fixture(t, (path, res, info) => {
      if (path === '/') return json(res, info);
      if (closed.length === 32) return json(res, empty);
      closed.push(once(res, 'close'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"scope":');
      if (closed.length === 32) full.resolve();
    });
    const channels = await Promise.all(Array.from({ length: 5 }, () => connect(node)));
    const deadline = performance.now() + 800;
    const jobs = channels.slice(0, 4).flatMap(channel => Array.from({ length: 8 },
      () => assert.rejects(callWithDeadline(channel, 'search', query, deadline), unavailable)));
    await full.promise;
    await assert.rejects(channels[0].search(query), capacity);
    await assert.rejects(channels[4].search(query), capacity);
    await Promise.all([...jobs, ...closed]);
    assert.equal(calls.length, 37);
    assert.deepEqual(await channels[4].search(query), empty);
    assert.equal(calls.length, 38);
  });
