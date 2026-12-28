import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { newPeopleRequest } from '../../../core/people.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { connect } from '../index.mjs';
import { fixture, json, listen, sample } from './local.mjs';

const epoch = 'g'.repeat(22);
const next = 'A'.repeat(22);
const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];
const posts = { terms: ['京都'] };
const empty = { records: [], cursor: null };
const people = { version: 1, epoch };

function query() {
  return {
    mode: 'people', requestId: newPeopleRequest(epoch), limit: 2,
    must: [['民泊', '民宿'], ['中日双语']], prefer: [['入住指南']],
  };
}

function receipt({ mode, requestId }, records = [], cursor = null) {
  return { mode, requestId, records, cursor };
}

function gateway(t, search, peopleEpoch) {
  return listen(t, createGateway({ directory: {
    peopleEpoch, search,
    read() { throw new Error('unexpected read'); },
    submit() { throw new Error('unexpected submit'); },
  } }));
}

test('an old node still supports posts but never receives grouped queries through any of the three entries', async t => {
  const calls = [];
  const node = await gateway(t, input => { calls.push(input); return empty; });
  for (const path of entries) {
    const channel = await connect(node + path);
    assert.ok(!Object.hasOwn(channel, 'peopleEpoch'));
    await assert.rejects(channel.search(query()), { code: 'UNSUPPORTED' });
    assert.deepEqual(await channel.search(posts), { scope: 'local', ...empty });
  }
  assert.deepEqual(calls, [posts, posts, posts]);
});

test('each channel sends one unmodified page request per action, carrying errors without replay', async t => {
  const calls = [];
  const record = sample().publish(1);
  const cursor = '🌐'.repeat(256);
  let failure;
  const node = await gateway(t, input => {
    calls.push(input);
    if (failure) throw Object.assign(new Error('private'), { code: failure });
    return input.cursor ? receipt(input) : receipt(input, [record], cursor);
  }, epoch);
  for (const path of entries) {
    const channel = await connect(node + path);
    assert.ok(Object.isFrozen(channel));
    assert.equal(channel.peopleEpoch, epoch);
    const input = query();
    const page = { ...input, cursor };
    failure = null;
    const first = await channel.search(input);
    assert.deepEqual(first, { scope: 'local', ...receipt(input, [record], cursor) });
    assert.deepEqual(await channel.search(input), first);
    assert.deepEqual(await channel.search(page), { scope: 'local', ...receipt(input) });
    for (failure of ['CAPACITY', 'INVALID_INPUT', 'UNAVAILABLE']) {
      await assert.rejects(channel.search(page), { code: failure, message: failure });
    }
    assert.deepEqual(calls.splice(0), [input, input, page, page, page, page]);
  }
});

test('reject malformed capability, mixed modes and stale or non-data parameters before sharing any terms', async t => {
  let advertised;
  const { node, calls } = await fixture(t, (_path, res, info) => json(res, { ...info, people: advertised }));
  for (advertised of [null, false, {}, { epoch }, { version: 2, epoch }, { ...people, hint: true },
    { ...people, epoch: 'x'.repeat(22) }, { ...people, epoch: epoch + '=' }]) {
    await assert.rejects(connect(node), /UNAVAILABLE|UNSUPPORTED_VERSION/);
  }
  advertised = people;
  const channel = await connect(node);
  const input = query();
  let touched = false;
  const group = ['a'];
  Object.defineProperty(group, 0, { get() { touched = true; return 'x'; } });
  for (const bad of [
    { ...input, ...posts }, { ...posts, owner: sample().key.owner }, { ...input, limit: 21 },
    { ...input, mode: 'unknown' }, { ...input, requestId: newPeopleRequest(next) },
    { ...input, requestId: [epoch, Date.now() - 121000, next].join('.') },
    { ...input, must: [group] }, { ...input, cursor: 'bad\0cursor' }, { ...input, cursor: 'x'.repeat(257) },
    { ...input, get mode() { touched = true; return 'people'; } },
    new Proxy(input, { getOwnPropertyDescriptor() { touched = true; } }),
  ]) await assert.rejects(channel.search(bad), { code: 'INVALID_INPUT' });
  assert.equal(touched, false);
  assert.ok(calls.every(c => c.path === '/'));
});

test('bad receipts, wrong grouping and cross-mode responses fail closed even with a valid signature', async t => {
  let response;
  const { node } = await fixture(t, (path, res, info) => json(res, path === '/' ? { ...info, people } : response));
  const channel = await connect(node);
  const input = { ...query(), cursor: 'page2' };
  const author = sample();
  const a = author.publish(1);
  const b = sample().publish(1, '民宿入住指南，中日双语');
  const page = { ...receipt(input, [b, a]), scope: 'local' };
  for (const changes of [
    { ...empty, mode: undefined, requestId: undefined }, { scope: 'pair' }, { mode: 'posts' },
    { requestId: newPeopleRequest(epoch) }, { cursor: '' }, { cursor: 'page2' }, { cursor: 'x'.repeat(257) },
    { cursor: '\u007f' }, { cursor: undefined }, { extra: true }, { records: [a, a] }, { records: [a, b] },
    { records: [author.publish(1, '不符合')] }, { records: [author.withdraw(2)] },
    { records: [author.publish(1, a.body.text, 1)] },
    { records: [{ ...a, body: { ...a.body, text: b.body.text } }] },
  ]) {
    response = { ...page, ...changes };
    await assert.rejects(channel.search(input), { code: 'UNAVAILABLE' });
  }
  response = page;
  await assert.rejects(channel.search(posts), { code: 'UNAVAILABLE' });
  await assert.rejects(channel.search({ ...input, limit: 1 }), { code: 'UNAVAILABLE' });
  await assert.rejects(channel.search({ ...input, owner: a.body.owner }), { code: 'UNAVAILABLE' });
  assert.deepEqual(await channel.search(input), page);
});

test('snapshot original words through renewal, then stop before sending a query to a new epoch', async t => {
  let sequence = 0;
  const { node, calls } = await fixture(t, (path, res, info, data) => {
    if (path !== '/') return json(res, { scope: 'local', ...(data.mode ? receipt(data) : empty) });
    sequence++;
    json(res, sequence <= 2
      ? { ...info, people, expiresAt: Date.now() + 100 }
      : { ...info, people: { version: 1, epoch: next } });
  });
  const channel = await connect(node);
  const input = { ...query(), must: [['İ'.repeat(48)]] };
  const original = structuredClone(input);
  await delay(120);
  const pending = channel.search(input);
  input.must[0][0] = 'private';
  await pending;
  assert.deepEqual(calls.at(-1).data, original);
  await delay(120);
  await assert.rejects(channel.search(original), { code: 'INVALID_INPUT' });
  assert.deepEqual(calls.map(c => c.path), ['/', '/', '/v1/search', '/']);
  assert.equal(channel.peopleEpoch, epoch);
  assert.deepEqual(await channel.search(posts), { scope: 'local', ...empty });
  assert.equal((await connect(node)).peopleEpoch, next);
});
