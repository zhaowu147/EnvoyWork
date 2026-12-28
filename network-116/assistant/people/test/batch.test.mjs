import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { checkPair } from '../../pair/index.mjs';
import { createPeopleFinder } from '../index.mjs';

const node = 'http://127.0.0.1:51170';
const peer = 'http://127.0.0.1:51171';
const pair = pairId(node, peer);
const query = { must: [['京都']] };
const keyOf = ({ body: { owner, id } }) => ({ owner, id });

function fixture(count = 5) {
  const authors = Array.from({ length: count }, () => createOwner());
  function post(i, extra = {}) {
    return signPost({
      action: 'publish', pair, owner: authors[i].owner, id: 'entry-' + i, version: 1,
      text: '京都', keywords: [], audience: 'public', contact: false, expiresAt: null, ...extra,
    }, authors[i].privateKey);
  }
  const records = authors.map((_, i) => post(i));
  const withdrawal = signPost({
    ...keyOf(records[0]), pair, version: 2, action: 'withdraw',
  }, authors[0].privateKey);
  const calls = { searches: 0, singles: 0, batches: [] };
  function row(key) {
    const record = records.find(r => r.body.owner === key.owner && r.body.id === key.id);
    return { ...key, status: 'active', record };
  }
  function answer({ keys }) {
    return { scope: 'local', items: keys.map(row) };
  }
  function channel(node, peer) {
    return {
      node, peer, pair, peopleEpoch: 'A'.repeat(22),
      read(key) {
        calls.singles++;
        return { scope: 'local', status: 'active', record: row(key).record };
      },
      readBatch(input) {
        calls.batches.push(input);
        return answer(input);
      },
    };
  }
  const local = channel(node, peer);
  const remote = channel(peer, node);
  local.search = ({ requestId }) => {
    calls.searches++;
    return { scope: 'local', mode: 'people', records, requestId, cursor: null };
  };
  const channels = { local, remote };
  return { channels, local, remote, records, calls, answer, post, withdrawal };
}

test('five signed candidates take one search and two parallel key-only requests, retried in order', async () => {
  const { channels, local, remote, records, calls } = fixture();
  const gate = Promise.withResolvers();
  const left = local.readBatch;
  const right = remote.readBatch;
  local.readBatch = async input => { await gate.promise; return left(input); };
  remote.readBatch = input => { gate.resolve(); return right(input); };
  const finder = createPeopleFinder(channels);
  const page = await finder.find(query);
  assert.equal(page.status, 'found');
  assert.equal(calls.searches, 1);
  assert.equal(calls.singles, 0);
  assert.equal(calls.batches.length, 2);
  for (const input of calls.batches) assert.deepEqual(input, { keys: records.map(keyOf) });
  assert.notEqual(calls.batches[0].keys, calls.batches[1].keys);
  assert.ok(page.records.every((item, i) => item.signature === records[i].signature));
  assert.equal(page.evidence.length, 5);
  const retry = await finder.find({ ...query, requestId: page.requestId });
  assert.ok(JSON.stringify(retry) === JSON.stringify(page));
  assert.equal(calls.searches, 2);
  assert.equal(calls.batches.length, 4);
});

test('without bilateral capability all five candidates retain individually paired reads', async () => {
  for (const missing of ['local', 'remote', 'both']) {
    const { channels, calls } = fixture();
    for (const side of ['local', 'remote']) if (missing === side || missing === 'both') {
      delete channels[side].readBatch;
    }
    const result = await createPeopleFinder(channels).find(query);
    assert.equal(result.status, 'found');
    assert.equal(calls.searches, 1);
    assert.equal(calls.singles, 10);
    assert.equal(calls.batches.length, 0);
  }
});

test('at most two five-key batches are active, out-of-order finishes preserve the page', async () => {
  const { channels, local, remote, records, answer } = fixture(19);
  const gate = Promise.withResolvers();
  let pending = 0;
  let peak = 0;
  const lengths = [];
  local.readBatch = remote.readBatch = async input => {
    lengths.push(input.keys.length);
    peak = Math.max(peak, ++pending);
    if (input.keys[0].id === 'entry-0') await gate.promise;
    await nextTurn();
    pending--;
    return answer(input);
  };
  const request = createPeopleFinder(channels).find({ ...query, limit: 19 });
  await nextTurn();
  gate.resolve();
  const result = await request;
  assert.equal(peak, 4);
  assert.deepEqual(lengths, [5, 5, 5, 5, 5, 5, 4, 4]);
  assert.equal(result.records.length, records.length);
  assert.ok(result.records.every((item, i) => item.signature === records[i].signature));
});

test('malformed batches never fall back, retry or recommend even a well-formed sibling', async () => {
  for (const change of [
    r => { r.scope = 'pair'; },
    r => { r.extra = 1; },
    r => { r.items.reverse(); },
    r => { r.items.pop(); },
    r => { r.items[1] = r.items[0]; },
    r => { r.items[0].extra = true; },
    r => { r.items[1].record = r.items[0].record; },
    r => { r.items[0].status = 'withdrawn'; },
    r => { r.items[1].record.body.text = 'invalid'; },
    (r, post) => { r.items[1].record = post(1, { pair: pairId(node, 'http://127.0.0.1:51172') }); },
    () => { throw Object.assign(new Error('internal'), { code: 'UNSUPPORTED' }); },
  ]) {
    const { channels, remote, calls, post } = fixture(2);
    const send = remote.readBatch;
    remote.readBatch = input => {
      const reply = structuredClone(send(input));
      change(reply, post);
      return reply;
    };
    const result = await createPeopleFinder(channels).find(query);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.records.length, 0);
    assert.equal(calls.searches, 1);
    assert.equal(calls.singles, 0);
    assert.equal(calls.batches.length, 2);
  }
});

for (const reason of ['withdrawn', 'newer', 'conflict']) {
  test('retain signed ' + reason + ' from one batch arm immediately despite a failed peer', async () => {
    const { channels, local, remote, records, post, answer, withdrawal } = fixture(2);
    const waiting = Promise.withResolvers();
    const stale = records[0];
    const key = keyOf(stale);
    const record = reason === 'withdrawn' ? withdrawal : post(0, {
      text: '京都 改', version: reason === 'newer' ? 2 : 1,
    });
    local.readBatch = () => waiting.promise;
    remote.readBatch = input => {
      const response = answer(input);
      response.items[0] = { ...key, status: reason === 'withdrawn' ? 'withdrawn' : 'active', record };
      return response;
    };
    const finder = createPeopleFinder(channels);
    const pending = finder.find(query);
    await nextTurn();
    const concurrent = await checkPair({ local: remote, remote: local }, key);
    assert.equal(concurrent.confirmed, false);
    assert.equal(concurrent.status, reason === 'newer' ? 'unverified' : reason);
    waiting.resolve({ scope: 'local', items: [] });
    assert.equal((await pending).records.length, 0);
    local.readBatch = remote.readBatch = answer;
    const again = await finder.find(query);
    assert.equal(again.status, 'partial');
    assert.equal(again.records.length, 1);
    assert.ok(again.records[0].signature === records[1].signature);
  });
}

test('valid missing states, a newer post and a withdrawn sibling never replace the assigned hits', async () => {
  const { channels, remote, answer, records, post, withdrawal } = fixture();
  remote.readBatch = input => {
    const { items } = answer(input);
    Object.assign(items[0], { status: 'withdrawn', record: withdrawal });
    Object.assign(items[1], { status: 'expired', record: null });
    Object.assign(items[2], { status: 'missing', record: null });
    items[3].record = post(3, { version: 2 });
    return { scope: 'local', items };
  };
  const result = await createPeopleFinder(channels).find(query);
  assert.equal(result.status, 'partial');
  assert.equal(result.records.length, 1);
  assert.equal(result.evidence.length, 1);
  assert.ok(result.records[0].signature === records[4].signature);
});

test('a concurrent signed withdrawal still invalidates the completed first chunk', async () => {
  const { channels, local, remote, answer, records, withdrawal, calls } = fixture(6);
  const waiting = Promise.withResolvers();
  remote.readBatch = input => input.keys.length === 1 ? waiting.promise : answer(input);
  const pending = createPeopleFinder(channels).find({ ...query, limit: 6 });
  await nextTurn();
  local.read = () => ({ scope: 'local', status: 'withdrawn', record: withdrawal });
  assert.equal((await checkPair(channels, keyOf(records[0]))).status, 'withdrawn');
  waiting.resolve(answer({ keys: [keyOf(records[5])] }));
  const result = await pending;
  assert.equal(result.records.length, 5);
  assert.ok(result.records.every((item, i) => item.signature === records[i + 1].signature));
  assert.deepEqual(calls.batches.map(input => input.keys.length), [5, 1]);
});

test('a bad chunk leaves independently verified positions intact and never spawns single reads', async () => {
  const { channels, remote, answer, records, calls } = fixture(6);
  remote.readBatch = input => input.keys.length === 5 ? { scope: 'local', items: [] } : answer(input);
  const result = await createPeopleFinder(channels).find({ ...query, limit: 6 });
  assert.equal(result.status, 'partial');
  assert.equal(result.records.length, 1);
  assert.ok(result.records[0].signature === records[5].signature);
  assert.equal(calls.singles, 0);
  assert.equal(calls.batches.length, 2);
});

test('capacity stops queued chunks while an in-flight valid chunk can finish', async () => {
  const { channels, remote, calls, answer } = fixture(20);
  const waiting = Promise.withResolvers();
  remote.readBatch = input => {
    if (input.keys[0].id === 'entry-0') throw Object.assign(new Error('limit'), { code: 'CAPACITY' });
    return waiting.promise.then(() => answer(input));
  };
  const pending = createPeopleFinder(channels).find({ ...query, limit: 20 });
  await nextTurn();
  waiting.resolve();
  const result = await pending;
  assert.equal(result.status, 'partial');
  assert.equal(result.code, 'CAPACITY');
  assert.equal(result.records.length, 5);
  assert.equal(calls.batches.length, 2);
  assert.equal(calls.singles, 0);
});
