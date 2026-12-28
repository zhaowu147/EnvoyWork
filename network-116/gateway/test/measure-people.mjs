// End-to-end local lookup calibration, including gateway and client validation.
// No external targets, saved identities, private input or persistent directory.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { connect } from '../../assistant/connection/index.mjs';
import { createOwner, signPost } from '../../core/index.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { createGateway } from '../index.mjs';

const directory = openDirectory({ path: ':memory:' });
const server = createGateway({ directory });

function seed() {
  const addresses = new Set();
  for (let i = 0; i < 10_000; i++) {
    const { owner, privateKey } = createOwner();
    addresses.add(owner);
    directory.submit(signPost({
      owner, id: 'profile', action: 'publish', version: 1, audience: 'public', contact: false,
      text: '京都民宿，中日双语 ' + i, keywords: ['民泊運営'], expiresAt: null,
    }, privateKey));
  }
  return addresses;
}

function summary(ms) {
  ms.sort((a, b) => a - b);
  const at = q => +ms[Math.ceil(q * ms.length) - 1].toFixed(2);
  return { n: ms.length, p50: at(.50), p95: at(.95), p99: at(.99) };
}

async function entries() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const node = 'http://127.0.0.1:' + server.address().port;
  return Promise.all(['/', '/agent/v1/SKILL.md', '/mcp'].map(path => connect(node + path)));
}

async function measure() {
  const remaining = seed();
  const beforeMiB = Math.round(process.memoryUsage().rss / 2 ** 20);
  const channels = await entries();
  const times = { first: [], http: [], mcp: [], retry: [] };
  async function lookup(index, query, series) {
    const start = performance.now();
    const result = await channels[index].search(query);
    series.push(performance.now() - start);
    assert.equal(result.records.length, 20);
    return result;
  }

  const start = performance.now();
  for (let i = 0; i < 500; i++) {
    const index = i % channels.length;
    const input = {
      mode: 'people', requestId: newPeopleRequest(channels[index].peopleEpoch),
      must: [['民宿', '民泊'], ['中日双语']], limit: 20,
    };
    const series = i === 0 ? times.first : index === 2 ? times.mcp : times.http;
    const page = await lookup(index, input, series);
    for (const record of page.records) assert.ok(remaining.delete(record.body.owner));
    if (i % 10 === 0) {
      const retry = await lookup(index === 2 ? 0 : 2, input, times.retry);
      assert.deepEqual(retry, page);
    }
  }
  assert.equal(remaining.size, 0);
  console.log(JSON.stringify({
    node: process.version, covered: 10_000, elapsedMs: Math.round(performance.now() - start),
    beforeMiB, peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    firstMs: +times.first[0].toFixed(2), httpMs: summary(times.http),
    mcpMs: summary(times.mcp), retryMs: summary(times.retry),
  }));
}

async function capacity() {
  let identity;
  for (let i = 0; i < 16_385; i++) {
    if (i % 256 === 0) identity = createOwner();
    directory.submit(signPost({
      owner: identity.owner, id: String(i), version: 1, action: 'publish', text: '民宿',
      keywords: [], contact: false, audience: 'public', expiresAt: null,
    }, identity.privateKey));
  }
  const [home, skill, mcp] = await entries();
  const query = { mode: 'people', requestId: newPeopleRequest(home.peopleEpoch), must: [['民宿']] };
  for (const channel of [home, skill, mcp]) {
    await assert.rejects(channel.search(query), { code: 'CAPACITY' });
  }
  await mcp.submit(signPost({
    owner: identity.owner, id: '16384', version: 2, action: 'withdraw',
  }, identity.privateKey));
  const first = await home.search(query);
  assert.equal(first.records.length, 20);
  assert.deepEqual(await mcp.search(query), first);
  console.log(JSON.stringify({ rejected: 16_385, recovered: 16_384, records: 20, identicalRetry: true }));
}

try {
  if (process.argv.length === 2) await measure();
  else if (process.argv.length === 3 && process.argv[2] === '--capacity') await capacity();
  else throw new Error('Expected no option or --capacity');
} finally {
  server.closeAllConnections();
  server.close();
  directory.close();
}
