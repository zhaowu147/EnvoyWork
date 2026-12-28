import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { checkPair, connectMeshNode, newPeopleRequest } from '../../assistant/index.mjs';

export async function until(signal, report, check) {
  const start = performance.now();
  const deadline = start + 16_000;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    report.probes++;
    if (await check()) return Math.ceil(performance.now() - start);
    await wait(150, undefined, { signal });
  }
  report.timeouts++;
  throw new Error('TIMEOUT');
}

export async function originals(pair, keys, version, status = 'active') {
  const results = await Promise.all(keys.map(key => checkPair(pair, key)));
  if (!results.every(state => state.confirmed && state.status === status
      && state.record.body.version === version)) return null;
  return results.map(state => state.record);
}

export function exact(records, expected) {
  return records.length === expected.length
    && expected.every(wanted => records.some(item => item.signature === wanted.signature));
}

export async function indexed(channel, term, expected) {
  const page = await channel.meshSearch({ terms: [term], limit: 5 });
  return page.cursor === null && exact(page.records, expected);
}

export async function snapshot(site, paired) {
  const channel = await connectMeshNode(site.url);
  const { key, mailKey, peer, epoch } = channel.card.body;
  assert.equal(Boolean(peer), paired);
  assert.equal(Boolean(mailKey), paired);
  assert.ok(channel.meshEpoch === epoch && channel.peopleEpoch);
  return { channel, files: site.files(), key, mailKey, peer };
}

export async function restored(site, prior, report) {
  const next = await snapshot(site, Boolean(prior.peer));
  assert.ok(next.key === prior.key && next.peer === prior.peer);
  assert.ok(next.mailKey === prior.mailKey);
  assert.ok(next.channel.meshEpoch !== prior.channel.meshEpoch);
  assert.ok(next.channel.peopleEpoch !== prior.channel.peopleEpoch);
  assert.ok(next.files.length === prior.files.length && next.files.every((file, i) => file === prior.files[i]));
  report.nodesRetained++;
  if (next.mailKey) report.mailboxesRetained++;
  report.filesRetained += next.files.length;
  return next.channel;
}

// Use the same wire request before and after restart. A new assistant would
// already reject a stale prefix locally. Here the directory itself must refuse.
async function wire(site, mesh, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  const res = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: Number(new URL(site.url).port), agent: false,
      method: 'POST', path: mesh ? '/v6/search' : '/v1/search',
      headers: { 'content-type': 'application/json', 'content-length': bytes.length },
      signal: AbortSignal.timeout(3000),
    }, resolve);
    req.on('error', reject);
    req.end(bytes);
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    assert.ok(size <= 96 * 1024);
    chunks.push(chunk);
  }
  return { status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) };
}

export async function cursor(site, channel, query, mesh) {
  const epoch = mesh ? channel.meshEpoch : channel.peopleEpoch;
  const page = { ...query, mode: 'people', requestId: newPeopleRequest(epoch), limit: 1 };
  const first = await (mesh ? channel.meshSearch(page) : channel.search(page));
  assert.ok(first.records.length === 1 && first.cursor);
  const continuation = { ...page, cursor: first.cursor };
  const second = await wire(site, mesh, continuation);
  assert.ok(second.status === 200 && second.data.records.length === 1
    && second.data.records[0].signature !== first.records[0].signature);
  return async () => {
    const retry = await wire(site, mesh, continuation);
    assert.ok(retry.status === 400 && retry.data.error === 'INVALID_INPUT');
  };
}
