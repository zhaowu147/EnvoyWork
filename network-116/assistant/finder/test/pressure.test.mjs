import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { joinNetwork } from '../../mesh/index.mjs';
import { permitted, post, sites, terms } from '../../mesh/test/sites.mjs';
import { createPairFinder } from '../../pair/index.mjs';
import { createFinder, withDeadline } from '../index.mjs';

const node = 'http://127.0.0.1:11001';
const query = { terms: ['garden'], limit: 8 };
const page = (records, cursor = null) => ({ scope: 'local', records, cursor });
const active = record => ({ scope: 'local', status: 'active', record });
const busy = () => { throw Object.assign(new Error('Private transport detail.'), { code: 'CAPACITY' }); };
const finder = (search, read) => createFinder({ channel: { node, search, read } });

function row(id, author = createOwner(), fields = {}) {
  return signPost({ action: 'publish', owner: author.owner, text: 'Garden guide', id, version: 1,
    keywords: [], audience: 'public', expiresAt: null, contact: false, ...fields }, author.privateKey);
}

test('only a timely, explicit refusal changes an unavailable post search to capacity', async () => {
  let reads = 0;
  const read = () => { reads++; };
  const refused = await finder(busy, read).find(query);
  assert.deepEqual(refused, { status: 'capacity', code: 'CAPACITY', node, scope: 'local',
    records: [], evidence: [], owners: 0, cursor: null });
  const accessor = Object.defineProperty({}, 'code', { get: () => assert.fail('unexpected getter') });
  for (const error of [new Error('CAPACITY'), 'CAPACITY', accessor, Object.create({ code: 'CAPACITY' }),
    { code: 'UNAVAILABLE' }, { code: 'INVALID_INPUT' }]) {
    const result = await finder(() => { throw error; }, read).find(query);
    assert.equal(result.status, 'unavailable');
    assert.equal(Object.hasOwn(result, 'code'), false);
  }
  const empty = await finder(() => page([]), read).find(query);
  assert.equal(empty.status, 'empty');
  assert.equal(Object.hasOwn(empty, 'code'), false);
  assert.equal(reads, 0);
});

test('four healthy originals survive a fifth refusal with no refill, retry or continuation transfer', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => row(String(i)));
  let reads = 0;
  let searches = 0;
  const client = finder(({ cursor }) => {
    searches++;
    return cursor ? page(rows.slice(6)) : page(rows.slice(0, 6), 'tail');
  }, ({ id }) => {
    reads++;
    return id === '4' ? busy() : active(rows[Number(id)]);
  });
  const partial = await client.find(query);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.code, 'CAPACITY');
  assert.deepEqual(partial.records, rows.slice(0, 4));
  assert.deepEqual([partial.owners, partial.evidence.length, searches, reads], [4, 4, 1, 5]);
  assert.equal(partial.cursor, 'tail');
  await assert.rejects(client.find({ terms: ['changed'], cursor: partial.cursor }), { code: 'INVALID_INPUT' });
  assert.equal(searches, 1);
  const later = await client.find({ ...query, cursor: partial.cursor });
  assert.equal(later.status, 'found');
  assert.equal(Object.hasOwn(later, 'code'), false);
  assert.deepEqual(later.records, rows.slice(6));
  assert.deepEqual([searches, reads], [2, 6]);
});

test('an automatic search refusal keeps the last bound cursor and all still-current evidence', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const item = row('first');
  const searches = [];
  const client = finder(withDeadline(({ cursor }, deadline) => {
    searches.push([cursor, deadline]);
    if (!cursor) {
      now = 6000;
      return page([item], 'next');
    }
    return searches.length === 2 ? busy() : page([]);
  }), () => active(item));
  const result = await client.find(query);
  assert.deepEqual([result.status, result.code, result.cursor], ['partial', 'CAPACITY', 'next']);
  assert.deepEqual(result.records, [item]);
  assert.deepEqual(searches, [[undefined, 8000], ['next', 8000]]);
  now = 9000;
  const empty = await client.find({ ...query, cursor: result.cursor });
  assert.equal(empty.status, 'empty');
  assert.deepEqual(searches.at(-1), ['next', 17000]);
  const late = await finder(withDeadline((_, deadline) => {
    now = deadline;
    return busy();
  }), () => active(item)).find(query);
  assert.equal(late.status, 'unavailable');
  assert.equal(Object.hasOwn(late, 'code'), false);
});

test('a refused peer cannot undo a signed withdrawal observed on the same pair', async () => {
  const peer = 'http://127.0.0.1:11002';
  const pair = pairId(node, peer);
  const author = createOwner();
  const item = row('one', author, { pair });
  const withdrawal = signPost({ action: 'withdraw', owner: author.owner, id: 'one', version: 2, pair }, author.privateKey);
  let stopped = true;
  let reads = 0;
  const client = createPairFinder({
    local: { node, peer, pair, search: () => page([item]), read() {
      reads++;
      return stopped ? { status: 'withdrawn', scope: 'local', record: withdrawal } : active(item);
    } },
    remote: { node: peer, peer: node, pair, read() {
      reads++;
      return stopped ? busy() : active(item);
    } },
  });
  const first = await client.find(query);
  assert.deepEqual([first.status, first.code, first.records.length, reads], ['capacity', 'CAPACITY', 0, 2]);
  stopped = false;
  const stale = await client.find(query);
  assert.deepEqual([stale.status, stale.records.length, reads], ['partial', 0, 2]);
});

for (const route of ['/', '/mcp']) {
  test('loopback mesh checks every healthy group while one original is limited on ' + route, async t => {
    const [index, a, b, c, d] = await sites(t, [
      { neighbors: [1, 3] }, { peer: 2 }, { peer: 1 }, { peer: 4 }, { peer: 3 },
    ]);
    const healthy = [];
    for (const [left, right] of [[a, b], [c, d]]) {
      for (let i = 0; i < 3; i++) {
        const item = post(left, createOwner(), { id: String(i) });
        left.directory.submit(item);
        right.directory.merge({ record: item });
        index.index.merge({ record: item });
        if (left === c) healthy.push(item.signature);
      }
    }
    const network = await joinNetwork(index.node + route, permitted);
    const original = a.directory;
    a.directory = { ...original, read: busy };
    const partial = await network.lookup({ ...terms, limit: 8 });
    assert.deepEqual([partial.status, partial.code, partial.scope, partial.coverage],
      ['partial', 'CAPACITY', 'mesh', 'local']);
    assert.deepEqual(partial.records.map(r => r.signature).sort(), healthy.sort());
    assert.deepEqual([a.reads, b.reads, c.reads, d.reads], [1, 1, 3, 3]);
    assert.equal(index.searches, 1);
    assert.equal([a, b, c, d].reduce((sum, site) => sum + site.localSearches + site.searches, 0), 0);
    a.directory = original;
    const recovered = await network.lookup({ ...terms, limit: 8 });
    assert.equal(recovered.status, 'found');
    assert.equal(recovered.records.length, 6);
    assert.equal(Object.hasOwn(recovered, 'code'), false);
    const before = [a.reads, b.reads, c.reads, d.reads];
    index.index = { ...index.index, search: busy };
    const limited = await network.lookup(terms);
    assert.deepEqual([limited.status, limited.code, limited.records.length], ['capacity', 'CAPACITY', 0]);
    assert.deepEqual([a.reads, b.reads, c.reads, d.reads], before);
    assert.equal(index.searches, 3);
  });
}
