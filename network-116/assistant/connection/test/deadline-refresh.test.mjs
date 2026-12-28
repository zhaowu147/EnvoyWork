import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { callWithDeadline } from '../../finder/index.mjs';
import { connect } from '../index.mjs';
import { fixture, json } from './local.mjs';

const empty = { scope: 'local', records: [], cursor: null };

async function expiredChannel(t, respond = res => json(res, empty)) {
  // Only age the manifest. The transport and each deadline use real time.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const refresh = Promise.withResolvers();
  const searches = [];
  let manifests = 0;
  const { node } = await fixture(t, (path, res, info, data) => {
    if (path === '/v1/search') {
      searches.push(data.terms[0]);
      return respond(res);
    }
    if (path !== '/') return res.destroy();
    manifests++;
    const reply = () => json(res, { ...info, expiresAt: Date.now() + 300_000 });
    if (manifests === 2) refresh.resolve({ res, reply });
    else reply();
  });
  const channel = await connect(node);
  t.mock.timers.tick(300_001);
  return {
    channel,
    search(term, ms) {
      return callWithDeadline(channel, 'search', { terms: [term] }, performance.now() + ms);
    },
    refresh: refresh.promise,
    counts: () => ({ manifests, searches }),
  };
}

test('a second direct caller cannot extend the original five-second renewal', async t => {
  const site = await expiredChannel(t);
  const now = performance.now.bind(performance);
  let lag = 0;
  t.mock.method(performance, 'now', () => now() + lag);
  const direct = () => assert.rejects(site.channel.search({ terms: ['direct'] }), { code: 'UNAVAILABLE' });
  const first = direct();
  const renewal = await site.refresh;
  lag = 2000;
  const second = direct();
  lag = 5300;
  renewal.reply();
  await Promise.all([first, second]);
  assert.deepEqual(site.counts(), { manifests: 2, searches: [] });
});

for (const shortFirst of [true, false]) {
  test(`shared renewal keeps the longer search alive (short first: ${shortFirst})`,
    { timeout: 4000 }, async t => {
      const site = await expiredChannel(t);
      const short = () => assert.rejects(site.search('short', 250), { code: 'UNAVAILABLE' });
      const long = () => site.search('long', 2500);
      const [first, second] = shortFirst ? [short(), long()] : [long(), short()];
      const renewal = await site.refresh;
      await (shortFirst ? first : second);
      assert.deepEqual(site.counts(), { manifests: 2, searches: [] });
      renewal.reply();
      assert.deepEqual(await (shortFirst ? second : first), empty);
      assert.deepEqual(site.counts(), { manifests: 2, searches: ['long'] });
    });
}

test('expired search does not refresh, last waiter cancels, later search renews',
  { timeout: 3500 }, async t => {
    const site = await expiredChannel(t);
    await assert.rejects(site.search('expired', -1), { code: 'UNAVAILABLE' });
    assert.deepEqual(site.counts(), { manifests: 1, searches: [] });
    const failed = assert.rejects(site.search('short', 300), { code: 'UNAVAILABLE' });
    const { res } = await site.refresh;
    await Promise.all([failed, once(res, 'close')]);
    assert.equal(res.writableEnded, false);
    assert.deepEqual(await site.search('next', 1500), empty);
    assert.deepEqual(site.counts(), { manifests: 3, searches: ['next'] });
  });

test('time consumed by renewal is unavailable to the subsequent search',
  { timeout: 3500 }, async t => {
    const action = Promise.withResolvers();
    const site = await expiredChannel(t, res => action.resolve(res));
    const failed = assert.rejects(site.search('one', 1000), { code: 'UNAVAILABLE' });
    const renewal = await site.refresh;
    await delay(650);
    renewal.reply();
    const res = await action.promise;
    // Each leg fits separately. A fresh timeout for the second leg would accept this page.
    const late = setTimeout(() => json(res, empty), 650);
    t.after(() => clearTimeout(late));
    await Promise.all([failed, once(res, 'close')]);
    assert.equal(res.writableEnded, false);
    assert.deepEqual(site.counts(), { manifests: 2, searches: ['one'] });
  });
