import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';

export const keyOf = ({ body: { owner, id } }) => ({ owner, id });
export const receipt = record => ({
  ...keyOf(record), version: record.body.version,
  status: record.body.action === 'withdraw' ? 'withdrawn' : 'stored',
});

export function checks(stack, sites, kit, report, signal) {
  const hosts = new Set(sites.map(site => new URL(site.node).host));
  const probes = new WeakSet();
  const traffic = report.assistant = { info: 0, read: 0, search: 0, submit: 0, unexpected: 0 };
  function observe({ request }) {
    if (probes.has(request)) return;
    const route = /^\/v11\/(info|read|search|submit)$/.exec(request.path);
    if (route && hosts.has(request.getHeader('host'))) traffic[route[1]]++;
    else traffic.unexpected++;
  }
  subscribe('http.client.request.start', observe);
  stack.defer(() => unsubscribe('http.client.request.start', observe));

  // Direct HTTP checks also exercise invalid inputs a reference assistant
  // would reject before sending. Never follow a redirect or retry a failure.
  const refused = report.refusals = { INVALID_RECORD: 0, CONFLICT: 0, UNSUPPORTED: 0 };
  const statuses = { INVALID_RECORD: 400, CONFLICT: 409, UNSUPPORTED: 404 };
  async function wire({ node }, path, input, error) {
    signal.throwIfAborted();
    assert.ok(hosts.has(new URL(node).host));
    const req = request(node + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' }, agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    probes.add(req);
    const response = once(req, 'response');
    req.end(JSON.stringify(input));
    const [res] = await response;
    // The request can also fail after headers. Surface that through the
    // response iterator and the same anonymous failure path.
    req.on('error', () => res.destroy());
    const chunks = [];
    let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      assert.ok(total <= 256 * 1024);
      chunks.push(chunk);
    }
    assert.ok(res.complete);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.headers['content-type'], /^application\/json\b/i);
    assert.equal(res.statusCode, error ? statuses[error] : 200);
    const data = JSON.parse(Buffer.concat(chunks));
    if (error) {
      assert.deepEqual(data, { error });
      refused[error]++;
    } else report.httpOK++;
    return data;
  }

  const identities = new Map();
  const reader = kit.api.createPortableReader();
  async function connect(site, neighbors = []) {
    const { node } = site;
    const info = await wire(site, '/v11/info');
    const card = info.portable.card;
    assert.deepEqual(info, { network: 'EnvoyWork', version: '116', node, portable: { version: 1, card } });
    const body = kit.mesh.verifyCard(card, node);
    assert.equal(body.peer, null);
    assert.equal(body.mailKey, null);
    assert.deepEqual(body.neighbors.toSorted(), neighbors.map(peer => peer.node).sort());
    if (identities.has(node)) assert.equal(body.key, identities.get(node));
    identities.set(node, body.key);
    assert.equal(identities.size, new Set(identities.values()).size);
    const channel = await reader.connect(node);
    assert.equal(channel.node, node);
    return channel;
  }

  async function changes(site, lane, after = 0) {
    const page = await wire(site, '/v11/changes', { lane, after, limit: 32 });
    assert.equal(page.lane, lane);
    assert.equal(page.more, false);
    assert.match(page.epoch, /^[A-Za-z0-9_-]{16,128}$/);
    assert.ok(Array.isArray(page.items) && page.items.length <= 32);
    assert.ok(Number.isSafeInteger(page.next) && (page.items.length ? page.next > after : page.next === after));
    for (const item of page.items) assert.deepEqual(kit.portable.verifyPortableItem(item, lane), item);
    return page;
  }

  // Wait only for a specific signed state. Search exactly once after it has
  // arrived and compare the whole page, including the absence of duplicates.
  async function check(channel, sample, status, previous = []) {
    const active = status === 'active';
    const key = keyOf(sample);
    const expected = { status, record: active || status === 'withdrawn' ? sample : null };
    const end = performance.now() + 15_000;
    for (;;) {
      const actual = await wire(channel, '/v11/read', key);
      if (same(actual, expected)) break;
      assert.ok(previous.some(before => same(actual, before)));
      if (performance.now() >= end) throw Object.assign(new Error('LAG'), { code: 'LAG' });
      await sleep(100, null, { signal });
    }
    assert.deepEqual(await channel.read(key), expected);
    const term = sample.body.keywords?.[0] ?? key.id;
    const query = { terms: [term] };
    const wanted = { scope: 'local', records: active ? [sample] : [], cursor: null };
    assert.deepEqual(await wire(channel, '/v11/search', query), wanted);
    assert.deepEqual(await channel.search(query), wanted);
    report.observations[status]++;
  }

  return { wire, connect, changes, check };
}
