import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { newPeopleRequest } from '../../../core/people.mjs';
import { checkPair } from '../../pair/index.mjs';
import { createPeopleFinder } from '../index.mjs';

const node = 'http://127.0.0.1:51180';
const peer = 'http://127.0.0.1:51181';
const epoch = 'A'.repeat(22);
const otherEpoch = 'Q'.repeat(22);
const query = { must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']] };
const invalid = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const page = ({ requestId }, records, cursor = null) => ({
  mode: 'people', scope: 'local', requestId, records, cursor,
});
const active = record => ({ scope: 'local', status: 'active', record });
const refuse = code => { throw Object.assign(new Error('private diagnostic'), { code }); };

function setup(paired = false) {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'profile' };
  const pair = paired ? { pair: pairId(node, peer) } : {};
  const post = (version, extra) => signPost({
    ...key, ...pair, action: 'publish', version, audience: 'public', contact: false, expiresAt: null,
    text: '在京都经营民宿，中日双语', keywords: ['民泊運営', '入住指南'], ...extra,
  }, privateKey);
  const first = post(1);
  const withdrawal = signPost({ ...pair, ...key, action: 'withdraw', version: 2 }, privateKey);
  const searches = [];
  const reads = [];
  const local = {
    node, ...pair, ...(paired ? { peer } : {}), peopleEpoch: epoch,
    search(input) { searches.push(input); return page(input, [first]); },
    read(input) { reads.push(input); return active(first); },
  };
  const remote = paired && {
    node: peer, peer: node, ...pair,
    read(input) { reads.push(input); return active(first); },
  };
  const channels = paired ? { local, remote } : { local };
  return { local, remote, channels, key, post, first, withdrawal, searches, reads };
}

test('one anonymous page, canonical evidence, retry without advancing and explicit continuation', async () => {
  const { local, key, first, searches, reads } = setup();
  local.search = input => {
    searches.push(input);
    return input.cursor ? page(input, []) : page(input, [first], 'next');
  };
  const finder = createPeopleFinder({ local });
  const input = structuredClone(query);
  const pending = finder.find(input);
  input.must[0][0] = 'changed';
  const result = await pending;
  const { requestId, cursor } = result;
  assert.ok(requestId.startsWith(epoch + '.'));
  assert.deepEqual(searches, [{ ...query, limit: 5, mode: 'people', requestId }]);
  assert.deepEqual(reads, [key]);
  assert.equal(result.status, 'partial');
  assert.equal(result.incomplete, false);
  assert.equal(result.node, node);
  assert.equal(result.scope, 'local');
  assert.deepEqual(result.records, [first]);
  assert.deepEqual(result.evidence, [{
    rank: 2, mustText: [0, 1], mustKeywords: [1], preferText: [], preferKeywords: [0],
  }]);
  const equivalent = { ...query, must: [[' 中日双语 '], ['民泊', '民宿']], requestId };
  assert.deepEqual(await finder.find(equivalent), result);
  assert.equal((await finder.find({ ...query, requestId, cursor })).status, 'empty');
  assert.equal(searches.length, 3);
  assert.equal(searches[2].cursor, 'next');
  assert.notEqual((await finder.find(query)).requestId, requestId);
});

test('invalid continuation, altered conditions or stale epoch never start a new rotation', async () => {
  const { local, searches, key } = setup();
  const finder = createPeopleFinder({ local });
  for (const extra of [
    { cursor: 'next' }, { limit: 21 }, { must: [] }, { mode: 'people' }, { owner: null },
    { requestId: null }, { terms: ['民宿'] }, { must: [['民宿'], ['民宿', '民泊']] },
    { cursor: 'x'.repeat(257), requestId: newPeopleRequest(epoch) },
  ]) await assert.rejects(finder.find({ ...query, ...extra }), invalid);
  const { requestId } = await finder.find(query);
  const stale = requestId.replace(/\.\d{13}\./, '.1000000000000.');
  for (const change of [
    { must: [['大阪']] }, { prefer: [] }, { owner: key.owner }, { limit: 2 },
    { requestId: stale }, { requestId: newPeopleRequest(otherEpoch) },
  ]) {
    const result = await finder.find({ ...query, requestId, ...change });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.code, 'INVALID_INPUT');
    assert.equal(result.requestId, change.requestId ?? requestId);
  }
  assert.equal(searches.length, 1);
});

test('old service gets no words, transport failures keep the same request ID and expose no diagnostic', async () => {
  const { local, searches, first } = setup();
  delete local.peopleEpoch;
  const unsupported = await createPeopleFinder({ local }).find(query);
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.requestId, null);
  assert.equal(searches.length, 0);
  local.peopleEpoch = epoch;
  const finder = createPeopleFinder({ local });
  let requestId;
  for (const [reason, expected] of [
    ['private diagnostic', 'unavailable'], ['CAPACITY', 'capacity'],
    ['UNSUPPORTED', 'unsupported'], ['INVALID_INPUT', 'unavailable'],
  ]) {
    local.search = input => { searches.push(input); refuse(reason); };
    const result = await finder.find(requestId ? { ...query, requestId } : query);
    requestId ??= searches[0].requestId;
    assert.equal(result.requestId, requestId);
    assert.equal(result.status, expected);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
  assert.equal(searches.length, 4);
  local.search = input => page(input, [first]);
  assert.equal((await finder.find({ ...query, requestId })).status, 'found');
  local.read = () => refuse('CAPACITY');
  assert.equal((await finder.find(query)).status, 'capacity');
});

test('wrong mode, echo, scope, page size, duplicate owners or inverted ranks do not produce a result', async () => {
  const { local, first, reads, post } = setup();
  const better = setup().post(1, { text: '入住指南 民宿 中日双语' });
  const finder = createPeopleFinder({ local });
  const large = Array(6).fill(first);
  for (const override of [
    { mode: 'posts' }, { requestId: newPeopleRequest(epoch) }, { scope: 'pair' }, { extra: 1 },
    { cursor: '\n' }, { cursor: 'x'.repeat(257) }, { records: large },
    { records: [first, post(1, { id: 'ad' })] }, { records: [first, better] },
  ]) {
    local.search = input => ({ ...page(input, [first]), ...override });
    const result = await finder.find(query);
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.records, []);
  }
  assert.equal(reads.length, 0);
});

test('same terms in a newer text are not evidence for the older position, rollback remains blocked', async () => {
  for (const paired of [false, true]) {
    const { local, remote, channels, first, post } = setup(paired);
    const second = post(2, { text: '中日双语 民宿 入住指南' });
    let current = second;
    local.read = () => active(current);
    if (paired) remote.read = local.read;
    const finder = createPeopleFinder(channels);
    for (const version of [second, first]) {
      current = version;
      const result = await finder.find(query);
      assert.equal(result.status, 'partial');
      assert.equal(result.incomplete, true);
      assert.deepEqual(result.records, []);
    }
    current = second;
    local.search = input => page(input, [second]);
    const fresh = await finder.find(query);
    assert.deepEqual(fresh.records, [second]);
    assert.equal(fresh.evidence[0].rank, 11);
  }
});

test('bad signature, wrong identity, missing, expired, conflicted or unrelated never mean empty', async () => {
  const { local, first, channels, post } = setup();
  const finder = createPeopleFinder(channels);
  const changed = structuredClone(first);
  changed.body.text += ' changed';
  for (const record of [changed, setup(true).first, post(1, { id: 'unrelated', text: '京都' })]) {
    local.search = input => page(input, [record]);
    const result = await finder.find(query);
    assert.equal(result.status, 'partial');
    assert.equal(result.records.length, 0);
  }
  const other = setup().first;
  for (const reply of [
    active(changed), active(other), active(post(1, { id: 'wrong' })),
    ...['missing', 'expired', 'conflict'].map(status => ({ scope: 'local', status, record: null })),
  ]) {
    local.search = input => page(input, [first]);
    local.read = () => reply;
    const result = await createPeopleFinder(channels).find(query);
    assert.equal(result.status, 'partial');
    assert.equal(result.records.length, 0);
  }
});

test('paired reads run in parallel, receive only owner/id even on continuation, no single-source fallback', async () => {
  const { local, remote, channels, first, key, reads } = setup(true);
  assert.throws(() => createPeopleFinder({ local }), invalid);
  assert.throws(() => createPeopleFinder({ ...channels, remote: { ...remote, peer } }), invalid);
  const finder = createPeopleFinder(channels);
  const gate = Promise.withResolvers();
  let peerSearches = 0;
  remote.search = () => { peerSearches++; };
  local.search = input => input.cursor ? page(input, [first]) : page(input, [], 'next');
  local.read = async input => { reads.push(input); await gate.promise; return active(first); };
  remote.read = input => { reads.push(input); gate.resolve(); return active(first); };
  const { cursor, requestId } = await finder.find(query);
  const more = { ...query, cursor, requestId };
  const result = await finder.find(more);
  assert.equal(result.scope, 'pair');
  assert.deepEqual(result.records, [first]);
  assert.deepEqual(reads, [key, key]);
  assert.equal(peerSearches, 0);
  remote.read = () => refuse('UNAVAILABLE');
  const down = await finder.find(more);
  assert.equal(down.status, 'unavailable');
  assert.deepEqual(down.records, []);
  remote.read = () => refuse('CAPACITY');
  assert.equal((await finder.find(more)).status, 'capacity');
});

test('one signed withdrawal or same-version conflict also binds checkPair and later searches', async () => {
  for (const status of ['withdrawn', 'conflict']) {
    const { channels, remote, first, key, post, withdrawal } = setup(true);
    const finder = createPeopleFinder(channels);
    remote.read = () => status === 'withdrawn'
      ? { scope: 'local', status, record: withdrawal }
      : active(post(1, { text: '民宿 中日双语 新文本' }));
    const result = await finder.find(query);
    assert.equal(result.status, 'partial');
    assert.equal(result.records.length, 0);
    remote.read = () => active(first);
    assert.equal((await checkPair(channels, key)).status, status);
    assert.equal((await createPeopleFinder(channels).find(query)).records.length, 0);
  }
});

test('a concurrent check invalidates earlier page hits before return', async () => {
  const { local, remote, channels, key, first, withdrawal } = setup(true);
  const other = setup(true).first;
  local.search = input => page(input, [first, other]);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let current = active(first);
  local.read = async input => {
    if (input.owner === key.owner) return current;
    paused.resolve();
    await resume.promise;
    return active(other);
  };
  remote.read = input => active(input.owner === key.owner ? first : other);
  const pending = createPeopleFinder(channels).find(query);
  await paused.promise;
  current = { scope: 'local', status: 'withdrawn', record: withdrawal };
  assert.equal((await checkPair(channels, key)).status, 'withdrawn');
  resume.resolve();
  const result = await pending;
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.records, [other]);
  assert.equal(result.evidence.length, 1);
});

test('reader capacity stops the page and keeps earlier checked items with an explicit reason', async () => {
  const { local, first } = setup();
  const second = setup().first;
  const third = setup().first;
  let calls = 0;
  local.search = input => page(input, [first, second, third], 'more');
  local.read = () => ++calls === 1 ? active(first) : refuse('CAPACITY');
  const result = await createPeopleFinder({ local }).find(query);
  assert.equal(calls, 2);
  assert.equal(result.status, 'partial');
  assert.equal(result.incomplete, true);
  assert.equal(result.code, 'CAPACITY');
  assert.equal(result.cursor, 'more');
  assert.deepEqual(result.records, [first]);
});

test('request binding limit preserves retries until expiry and then frees space', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { local } = setup();
  let calls = 0;
  local.search = input => { calls++; return page(input, []); };
  const { find } = createPeopleFinder({ local });
  const { requestId } = await find(query);
  for (let i = 1; i < 1024; i++) assert.equal((await find(query)).status, 'empty');
  const busy = await find(query);
  assert.equal(busy.status, 'capacity');
  assert.equal(calls, 1024);
  assert.equal((await find({ ...query, requestId })).status, 'empty');
  t.mock.timers.tick(120_000);
  assert.equal((await find({ ...query, requestId })).code, 'INVALID_INPUT');
  assert.equal((await find(query)).status, 'empty');
  assert.equal(calls, 1026);
});
