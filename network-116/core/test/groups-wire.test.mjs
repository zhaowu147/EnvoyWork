import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createOwner, pairId } from '../index.mjs';
import { signFeed } from '../feed.mjs';
import { createDisplayTree, signDisplay } from '../display.mjs';
import { readDisplayFeed, readFeed } from '../../transport/feed.mjs';

const cursor = { mode: 'delta', base: 0, after: 0 };
const empty = { base: 0, tip: 0, next: 0, more: false, reset: false, items: [] };
const root = createDisplayTree().root();

async function station(t, i) {
  const { owner, privateKey } = createOwner();
  const site = { calls: 0, failed: false };
  const server = createServer(async (req, res) => {
    site.calls++;
    try {
      if (req.method !== 'POST' || req.url !== site.path) throw new Error();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      site.arrived.resolve();
      await site.release;
      if (site.fault === 'silent') return;

      const at = Date.now();
      const page = signFeed(site.pin, privateKey, request, empty, at);
      let value = page;
      if (req.url === '/v9/feed') {
        const source = site.fault === 'pair' ? { ...site.pin, pair: site.otherPair } : site.pin;
        const seal = signDisplay(source, privateKey, { tip: 0, root, at });
        if (site.fault === 'signature') seal.signature = page.signature;
        value = { page, seal };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    } catch {
      site.failed = true;
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.equal(site.failed, false);
  });
  site.pin = {
    node: 'http://127.0.0.1:' + server.address().port,
    key: owner, stamp: randomBytes(16).toString('base64url'),
    pair: pairId('https://a' + i + '.invalid', 'https://b' + i + '.invalid'),
  };
  return site;
}

async function probe(site, read) {
  try {
    const result = await read(site.pin, cursor, performance.now() + 2000);
    const page = read === readFeed ? result : result.page;
    if (page.pair !== site.pin.pair) return 'WRONG_PAGE';
    if (read === readDisplayFeed && result.seal?.body.pair !== site.pin.pair) return 'WRONG_SEAL';
    return 'OK';
  } catch (error) {
    return error.code;
  }
}

test('eight independent feeds share v8/v9 capacity and recover after isolated faults', async t => {
  const sites = await Promise.all(Array.from({ length: 8 }, (_, i) => station(t, i)));
  for (const mixed of [false, true]) {
    const gate = Promise.withResolvers();
    const pending = sites.map((site, i) => {
      const legacy = mixed && i % 2 === 0;
      site.path = legacy ? '/v8/feed' : '/v9/feed';
      site.fault = mixed ? null : ['silent', 'pair', 'signature'][i];
      site.otherPair = sites[(i + 1) % sites.length].pin.pair;
      site.arrived = Promise.withResolvers();
      site.release = gate.promise;
      return probe(site, legacy ? readFeed : readDisplayFeed);
    });
    // No response is released until all eight independent servers have read a request.
    const arrived = Promise.all(sites.map(site => site.arrived.promise)).then(() => true);
    try {
      assert.equal(await Promise.race([arrived, Promise.race(pending).then(() => false)]), true);
      assert.equal(await probe(sites[0], mixed ? readDisplayFeed : readFeed), 'CAPACITY');
    } finally {
      gate.resolve();
    }
    if (!mixed) {
      const healthy = Promise.all(pending.slice(3)).then(results => results.every(s => s === 'OK'));
      assert.equal(await Promise.race([healthy, pending[0].then(() => false)]), true);
    }
    const expected = sites.map((_, i) => !mixed && i < 3 ? 'UNAVAILABLE' : 'OK');
    assert.deepEqual(await Promise.all(pending), expected);
    for (const site of sites) assert.equal(site.calls, mixed ? 2 : 1);
  }
});
