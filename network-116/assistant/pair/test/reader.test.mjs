import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { createFinder } from '../../finder/index.mjs';
import { checkPair, createPairFinder } from '../index.mjs';

const a = 'http://127.0.0.1:53101';
const b = 'http://127.0.0.1:53102';
const pair = pairId(a, b);
const query = { terms: ['京都', '民泊運営'] };
const page = (records, cursor = null) => ({ scope: 'local', records, cursor });
const reply = (status, record = null) => ({ scope: 'local', status, record });
const active = record => reply('active', record);
const stopped = status => ({ status, record: null, confirmed: false });
const invalid = { code: 'INVALID_INPUT' };

function fixture() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn' };
  const post = (version, extra = {}) => signPost({
    ...key, pair, action: 'publish', version, audience: 'public', contact: false,
    text: '在京都经营过民宿，中日双语', keywords: ['民泊運営'], expiresAt: null, ...extra,
  }, privateKey);
  const withdraw = version => signPost({ ...key, pair, action: 'withdraw', version }, privateKey);
  const first = post(1);
  const calls = [];
  const local = {
    node: a, peer: b, pair,
    search(input) { calls.push(['search', input]); return page([first]); },
    read(input) { calls.push(['left', input]); return active(first); },
  };
  const remote = {
    node: b, peer: a, pair,
    search() { throw new Error('never forward a query'); },
    read(input) { calls.push(['right', input]); return active(first); },
  };
  const channels = { local, remote };
  const check = () => checkPair(channels, key);
  return { channels, local, remote, first, key, post, withdraw, check, calls, privateKey };
}

test('both reads start independently and receive only owner/id, including on continuation', async () => {
  const { channels, local, remote, key, first, post, calls } = fixture();
  const second = post(2);
  const gate = Promise.withResolvers();
  const arrived = [];
  const inputs = [];
  let searches = 0;
  local.search = input => {
    inputs.push(input);
    return ++searches === 1 ? page([first], 'next') : page([second]);
  };
  local.read = async input => {
    arrived.push('A');
    assert.deepEqual(input, key);
    await gate.promise;
    return active(second);
  };
  remote.read = input => {
    arrived.push('B');
    assert.deepEqual(input, key);
    gate.resolve();
    return active(second);
  };
  const finder = createPairFinder(channels);
  const result = await finder.find({ ...query, limit: 1 });
  assert.equal(result.status, 'partial');
  assert.equal(result.scope, 'pair');
  assert.equal(result.node, a);
  assert.deepEqual(result.records, [second]);
  assert.deepEqual(result.evidence[0].keywordTerms, [1]);
  assert.deepEqual(result.evidence[0].textTerms, [0]);
  assert.equal(result.cursor, 'next');
  await assert.rejects(finder.find({ terms: ['大阪'], cursor: result.cursor }), invalid);
  const next = await finder.find({ ...query, cursor: result.cursor, limit: 1 });
  assert.equal(next.status, 'found');
  assert.deepEqual(inputs, [{ ...query, limit: 1 }, { ...query, limit: 1, cursor: 'next' }]);
  assert.deepEqual(arrived, ['A', 'B', 'A', 'B']);
  assert.deepEqual(calls, []);
});

test('no history or cache can replace two live responses', async () => {
  const { channels, remote, first, check, calls } = fixture();
  const finder = createPairFinder(channels);
  remote.read = () => reply('missing');
  assert.deepEqual(await check(), stopped('unverified'));
  const partial = await finder.find(query);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.records, []);
  remote.read = () => active(first);
  assert.deepEqual(await check(), { confirmed: true, status: 'active', record: first });
  remote.read = () => { throw new Error('private diagnostic'); };
  assert.deepEqual(await check(), stopped('unverified'));
  const down = await finder.find(query);
  assert.equal(down.status, 'unavailable');
  assert.deepEqual(down.records, []);
  assert.equal(calls.filter(([action]) => action === 'left').length, 5);
});

test('one withdrawal is terminal even against a higher signed post, also after swapping endpoints', async () => {
  const { local, remote, key, post, withdraw, check, channels } = fixture();
  const last = withdraw(2);
  local.read = () => active(post(5));
  remote.read = () => reply('withdrawn', last);
  assert.deepEqual(await check(), stopped('withdrawn'));
  remote.read = local.read;
  assert.deepEqual(await checkPair({ local: remote, remote: local }, key), stopped('withdrawn'));
  local.search = () => page([post(6)]);
  assert.deepEqual((await createPairFinder(channels).find(query)).records, []);
  local.read = () => reply('withdrawn', withdraw(3));
  remote.read = () => reply('withdrawn', last);
  assert.deepEqual(await check(), stopped('withdrawn'));
  local.read = remote.read;
  assert.deepEqual(await check(), { status: 'withdrawn', confirmed: true, record: last });
});

test('a higher version learned from one side or search blocks replay, even when it no longer matches', async () => {
  for (const source of ['local', 'remote', 'index']) {
    const { local, remote, channels, first, post, check } = fixture();
    const moved = post(4, { text: '大阪民宿' });
    const finder = createPairFinder(channels);
    if (source === 'index') local.search = () => page([moved]);
    else channels[source].read = () => active(moved);
    assert.deepEqual((await finder.find(query)).records, []);
    local.read = remote.read = () => active(first);
    assert.deepEqual(await check(), stopped('unverified'));
    local.read = remote.read = () => active(moved);
    assert.deepEqual((await check()).record, moved);
  }
});

test('a genuine same-version conflict sticks until a higher version, unsupported claims do not', async () => {
  const { local, remote, post, check } = fixture();
  const original = local.read;
  remote.read = () => reply('conflict');
  assert.deepEqual(await check(), stopped('unverified'));
  remote.read = original;
  assert.equal((await check()).confirmed, true);
  remote.read = () => active(post(1, { text: '京都旅館' }));
  assert.deepEqual(await check(), stopped('conflict'));
  remote.read = original;
  assert.deepEqual(await check(), stopped('conflict'));
  local.read = remote.read = () => active(post(2));
  assert.equal((await check()).confirmed, true);
});

test('invalid signatures, wrong owner, wrong group, single-source packets and fake status cannot poison evidence', async () => {
  const { local, remote, first, post, withdraw, privateKey, check, channels } = fixture();
  const { pair: omitted, ...singleBody } = first.body;
  const single = signPost(singleBody, privateKey);
  const wrongGroup = post(10, { pair: pairId(a, 'http://127.0.0.1:53103') });
  for (const bad of [
    active(single), active(wrongGroup), active(fixture().first), active(post(8, { id: 'other' })),
    active({ ...first, body: { ...first.body, version: 50 } }),
    reply('withdrawn', { ...withdraw(3), signature: first.signature }),
    { ...active(first), scope: 'pair' }, { ...active(first), extra: 'unknown' },
  ]) {
    remote.read = () => bad;
    assert.deepEqual(await check(), stopped('unverified'));
    remote.read = local.read;
    assert.equal((await check()).confirmed, true);
  }
  assert.throws(() => createFinder({ channel: local }), invalid);
  const hidden = createFinder({ channel: { node: a, read: local.read, search: local.search } });
  assert.deepEqual((await hidden.find(query)).records, []);
  local.search = () => page([single, wrongGroup]);
  assert.deepEqual((await createPairFinder(channels).find(query)).records, []);
});

test('expiry, empty replies and incomplete reads never yield confirmed content', async t => {
  const { local, remote, post, check } = fixture();
  for (const status of ['missing', 'expired', 'conflict']) {
    local.read = remote.read = () => reply(status);
    assert.deepEqual(await check(), stopped(status));
  }
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const temporary = post(2, { expiresAt: Date.now() + 1 });
  local.read = remote.read = () => active(temporary);
  assert.equal((await check()).confirmed, true);
  t.mock.timers.tick(1);
  assert.deepEqual(await check(), stopped('expired'));
  t.mock.timers.setTime(Date.now() - 1);
  assert.deepEqual(await check(), stopped('expired'));
});

test('reject mismatched sources, extra input fields and changes of origin during a read', async () => {
  const { channels, key, local, remote, first, check, calls } = fixture();
  assert.throws(() => createPairFinder({ local, remote: local }), invalid);
  await assert.rejects(checkPair({ local, remote: { ...remote, peer: b } }, key), invalid);
  await assert.rejects(checkPair(channels, { ...key, terms: ['private'] }), invalid);
  await assert.rejects(checkPair(channels, { ...key, get id() { throw Error('private'); } }), invalid);
  assert.equal(calls.length, 0);
  remote.read = () => {
    remote.node = 'http://127.0.0.1:53104';
    return active(first);
  };
  assert.deepEqual(await check(), stopped('unverified'));
});

test('a concurrent signed withdrawal invalidates an in-flight page', async () => {
  const { channels, local, remote, first, withdraw, check } = fixture();
  const started = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  remote.read = () => {
    started.resolve();
    return waiting.promise;
  };
  const pending = createPairFinder(channels).find(query);
  await started.promise;
  local.read = () => reply('withdrawn', withdraw(2));
  remote.read = () => active(first);
  assert.deepEqual(await check(), stopped('withdrawn'));
  waiting.resolve(active(first));
  const page = await pending;
  assert.equal(page.status, 'partial');
  assert.deepEqual(page.records, []);
});
