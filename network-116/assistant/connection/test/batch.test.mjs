import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { connect, connectPairNode } from '../index.mjs';
import { fixture, json } from './local.mjs';

const peer = 'http://127.0.0.1:1';
const enabled = { version: 1, max: 5 };
const missing = { scope: 'local', status: 'missing', record: null };

async function site(t) {
  const state = { paired: true, batchRead: enabled };
  const local = await fixture(t, (path, res, info, data) => {
    if (path === '/') {
      const group = state.paired ? { peer, pair: pairId(info.node, peer), phase: 3, scope: 'pair' } : {};
      return json(res, {
        ...info, ...group, batchRead: state.batchRead, expiresAt: Date.now() + 300000,
      });
    }
    if (state.failure) return state.failure(res);
    if (!data.keys) return json(res, missing);
    const items = data.keys.map(key => ({ ...key, status: 'missing', record: null }));
    json(res, state.reply ?? { scope: 'local', items });
  });
  return { ...local, state };
}

test('only an exact v1 offer at a verified pair enables HTTP batching', async t => {
  const { node, state } = await site(t);
  const key = { owner: createOwner().owner, id: 'test' };
  state.paired = false;
  assert.ok(!('readBatch' in await connect(node)));
  state.paired = true;
  for (state.batchRead of [
    undefined, false, null, { version: 2, max: 5 }, { version: 1, max: 6 },
    { ...enabled, endpoint: '/other' }, { version: '1', max: 5 },
  ]) {
    const channel = await connectPairNode(node);
    assert.ok(!('readBatch' in channel));
    assert.deepEqual(await channel.read(key), missing);
  }
});

test('all keys are validated before any request without getters, proxies or extra fields', async t => {
  const { node, calls } = await site(t);
  const channel = await connectPairNode(node);
  const key = { owner: createOwner().owner, id: 'a' };
  let touched = false;
  const getter = { get() { touched = true; return key; }, enumerable: true };
  const hidden = Object.defineProperty({ ...key }, 'secret', { value: 1 });
  const withGetter = Object.defineProperty([key], 0, getter);
  for (const input of [
    null, key, {}, { keys: [] }, { keys: [key, { ...key }] }, { keys: [key], terms: [] },
    { keys: Array.from({ length: 6 }, (_, i) => ({ ...key, id: String(i) })) },
    { keys: [key, { ...key, id: '' }] }, { keys: [{ ...key, owner: 'bad' }] },
    { keys: [hidden] }, { keys: [{ ...key, contact: false }] }, { keys: Array(2) },
    { keys: Object.assign([key], { extra: true }) }, { keys: withGetter },
    { keys: [Object.defineProperty({ ...key }, 'owner', getter)] },
    Object.defineProperty({}, 'keys', getter), { keys: new Proxy([key], getter) },
  ]) await assert.rejects(channel.readBatch(input), { code: 'INVALID_INPUT' });
  await assert.rejects(channel.read({ keys: [key] }), { code: 'INVALID_INPUT' });
  assert.equal(touched, false);
  assert.equal(calls.length, 1);
});

test('renewal keeps the original snapshot and a withdrawn capability prevents transmission', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { node, state, calls } = await site(t);
  const channel = await connectPairNode(node);
  const key = { owner: createOwner().owner, id: 'initial' };
  const input = { keys: [{ ...key }] };
  now += 300001;
  const pending = channel.readBatch(input);
  input.keys[0].id = 'changed';
  input.keys.push(key);
  assert.equal((await pending).items[0].id, 'initial');
  assert.ok(isDeepStrictEqual(calls.at(-1).data, { keys: [key] }));
  state.batchRead = undefined;
  now += 300001;
  await assert.rejects(channel.readBatch({ keys: [key] }), { code: 'UNSUPPORTED' });
  assert.deepEqual(calls.map(call => call.path), ['/', '/', '/v1/read', '/']);
  assert.deepEqual(await channel.read(key), missing);
});

test('eight batches share the channel limit with single reads and release slots on failure', async t => {
  const { node, state, calls } = await site(t);
  const channel = await connectPairNode(node);
  const owner = createOwner().owner;
  const keys = Array.from({ length: 5 }, (_, i) => ({ owner, id: String(i) }));
  const waiting = [];
  const full = Promise.withResolvers();
  state.failure = res => {
    waiting.push(res);
    if (waiting.length === 8) full.resolve();
  };
  const jobs = Array.from({ length: 8 }, () => channel.readBatch({ keys }));
  const settled = Promise.allSettled(jobs);
  await full.promise;
  await assert.rejects(channel.readBatch({ keys }), { code: 'CAPACITY' });
  await assert.rejects(channel.read(keys[0]), { code: 'CAPACITY' });
  assert.equal(calls.length, 9);
  for (const res of waiting) res.destroy();
  assert.ok((await settled).every(r => r.status === 'rejected' && r.reason.code === 'UNAVAILABLE'));
  state.failure = res => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(' '.repeat(452 * 1024) + JSON.stringify({
      scope: 'local', items: keys.map(key => ({ ...key, status: 'missing', record: null })),
    }));
  };
  await assert.rejects(channel.readBatch({ keys }), { code: 'UNAVAILABLE' });
  state.failure = null;
  assert.equal((await channel.readBatch({ keys })).items.length, 5);
});

test('each status is bound to its key, signature and pair, and bad batches are never replayed', async t => {
  const { node, state, calls } = await site(t);
  const channel = await connectPairNode(node);
  const { owner, privateKey } = createOwner();
  const keys = ['a', 'b', 'c', 'd', 'e'].map(id => ({ owner, id }));
  const post = fields => signPost({
    ...keys[0], version: 1, action: 'publish', pair: channel.pair,
    audience: 'public', text: '京都', keywords: [], contact: false, expiresAt: null, ...fields,
  }, privateKey);
  const live = post();
  const removed = signPost({
    ...keys[1], version: 2, action: 'withdraw', pair: channel.pair,
  }, privateKey);
  const items = ['active', 'withdrawn', 'expired', 'conflict', 'missing'].map((status, i) => ({
    ...keys[i], status, record: [live, removed][i] ?? null,
  }));
  state.reply = { scope: 'local', items };
  const reply = await channel.readBatch({ keys });
  assert.ok(isDeepStrictEqual(reply, state.reply));
  const change = (i, fields) => items.map((item, j) => i === j ? { ...item, ...fields } : item);
  const other = pairId(node, 'http://127.0.0.1:2');
  const wrong = [
    items.toReversed(), items.slice(1), [...items, items[0]], change(4, items[3]),
    change(0, { record: post({ pair: other }) }), change(0, { record: post({ id: 'e' }) }),
    change(0, { record: post({ expiresAt: Date.now() - 1 }) }),
    change(0, { record: { ...live, signature: removed.signature } }),
    change(0, { record: null }), change(1, { record: post(keys[1]) }),
    change(1, { record: { ...removed, signature: live.signature } }),
    change(2, { record: live }), change(3, { status: 'unknown' }), change(4, { extra: 1 }),
  ];
  for (state.reply of [
    { scope: 'pair', items }, { scope: 'local', items, extra: 1 }, missing,
    ...wrong.map(items => ({ scope: 'local', items })),
  ]) {
    const start = calls.length;
    await assert.rejects(channel.readBatch({ keys }), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
    assert.equal(calls.length, start + 1);
  }
  const beforeFailures = calls.length;
  state.failure = res => json(res, { error: 'CAPACITY' }, 429);
  await assert.rejects(channel.readBatch({ keys }), { code: 'CAPACITY' });
  state.failure = res => res.destroy();
  await assert.rejects(channel.readBatch({ keys }), { code: 'UNAVAILABLE' });
  assert.equal(calls.length, beforeFailures + 2);
  assert.ok(calls.slice(1).every(c => c.path === '/v1/read' && isDeepStrictEqual(c.data, { keys })));
});
