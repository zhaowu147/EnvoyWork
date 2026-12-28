import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { isDeepStrictEqual as same } from 'node:util';
import { checkCalls, count, enter, matches } from './queries.mjs';

// Use raw requests for invalid inputs. Assistant-side validation could mask
// acceptance of an invalid request by the actual server.
async function wire(site, path, message, status = 200) {
  const body = message && Buffer.from(JSON.stringify(message));
  const req = request(site.url + path, {
    method: body ? 'POST' : 'GET', agent: false, signal: AbortSignal.timeout(5000),
    headers: {
      Accept: 'application/json, text/event-stream',
      ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
    },
  });
  const received = once(req, 'response');
  req.end(body);
  const [res] = await received;
  assert.equal(res.statusCode, status);
  assert.equal(res.headers['cache-control'], 'no-store');
  const chunks = [];
  let length = 0;
  for await (const chunk of res) {
    length += chunk.length;
    assert.ok(length <= 256 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export async function contract(site, keys, previous) {
  const info = await wire(site, '/');
  const labels = { capabilities: info.capabilities, endpoints: info.endpoints };
  if (previous) assert.ok(same(labels, previous));
  assert.ok(same(info.batchRead, site.batch ? { version: 1, max: 5 } : undefined));
  for (const mesh of [false, true]) {
    for (const batch of [false, true]) {
      const expected = ['search', 'submit', 'read', 'describe'];
      const meta = {};
      if (mesh) {
        meta['envoywork.com/mesh'] = 1;
        expected.push('meshSearch');
      }
      if (batch) {
        meta['envoywork.com/batchRead'] = 1;
        if (site.batch) expected.push('readBatch');
      }
      const reply = await wire(site, '/mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/list', params: mesh || batch ? { _meta: meta } : {},
      });
      assert.ok(same(reply.result.tools.map(item => item.name).sort(), expected.sort()));
    }
  }
  if (!site.batch) {
    const rejected = await wire(site, '/v1/read', { keys }, 400);
    assert.ok(same(rejected, { error: 'INVALID_INPUT' }));
  }
  return labels;
}

async function concurrent(network, sites, data) {
  const gate = Promise.withResolvers();
  const arrived = new Set();
  const timer = setTimeout(gate.resolve, 2000, false);
  try {
    for (const site of sites) site.hold = async () => {
      arrived.add(site);
      if (arrived.size === 2) gate.resolve(true);
      assert.ok(await gate.promise);
    };
    const { result, calls } = await count(sites, data.keys, () => network.find(data.query));
    matches(result, data.posts);
    checkCalls(calls, true, true);
    assert.equal(arrived.size, 2);
  } finally {
    clearTimeout(timer);
    gate.resolve(false);
    for (const site of sites) site.hold = undefined;
  }
}

export async function refuse(report, kit, sites, data) {
  const [a, b] = sites;
  const { keys } = data;
  const invalid = [
    { keys: [] }, { keys: [keys[0], keys[0]] },
    { keys: [...keys, { ...keys[0], id: 'another' }] },
    { keys, terms: [data.marker] }, { keys: [keys[0], { ...keys[1], id: '' }] },
    { keys: [{ ...keys[0], contact: false }] },
  ];
  const api = kit.api;
  const channel = await api.connectMeshNode(a.url + '/mcp');
  report.rejected = 0;
  for (const input of invalid) {
    const error = await wire(a, '/v1/read', input, 400);
    assert.ok(same(error, { error: 'INVALID_INPUT' }));
    const { calls } = await count(sites, keys, () =>
      assert.rejects(channel.readBatch(input), { code: 'INVALID_INPUT' }));
    assert.deepEqual(calls, [[], []]);
    report.rejected++;
  }
  const { body, signature } = data.posts[0];
  for (const post of [data.foreign, { body: { ...body, version: 3 }, signature }]) {
    const error = await wire(b, '/v1/submit', post, 400);
    assert.ok(same(error, { error: 'INVALID_RECORD' }));
    report.rejected++;
  }

  const network = await enter(api, sites, a.url);
  await concurrent(network, sites, data);
  report.parallel = true;
  report.badReplies = 0;
  for (const alter of [
    rows => rows.reverse(),
    rows => rows.pop(),
    rows => { rows[1] = rows[0]; },
    rows => { rows[0].record.signature = rows[1].record.signature; },
    rows => { rows[0].record = data.foreign; },
  ]) {
    let changed = 0;
    b.mutate = packet => {
      alter(packet.items);
      changed++;
    };
    try {
      const { result, calls } = await count(sites, keys, () => network.find(data.query));
      assert.equal(changed, 1);
      assert.ok(['unavailable', 'partial'].includes(result.status) && !result.records.length);
      checkCalls(calls, true, true);
      report.badReplies++;
    } finally {
      b.mutate = undefined;
    }
  }
}
