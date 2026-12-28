import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { withDeadline } from '../../finder/index.mjs';
import { createPeopleFinder } from '../../people/index.mjs';
import { checkPair, createPairFinder } from '../index.mjs';

function fixture(t) {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const a = 'http://127.0.0.1:53101';
  const b = 'http://127.0.0.1:53102';
  const pair = pairId(a, b);
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn' };
  const record = signPost({
    ...key, pair, action: 'publish', version: 1, audience: 'public',
    contact: false, text: '京都', keywords: [], expiresAt: null,
  }, privateKey);
  const calls = [];
  const gate = Promise.withResolvers();

  function channel(side, node, peer) {
    function reader(method) {
      return withDeadline(async (input, deadline) => {
        calls.push([side, method, now, deadline, input]);
        await gate.promise;
        const row = { status: 'active', record };
        return method === 'read'
          ? { scope: 'local', ...row }
          : { scope: 'local', items: [{ ...key, ...row }] };
      });
    }
    return {
      node, peer, pair, peopleEpoch: 'A'.repeat(22),
      search: withDeadline(({ mode, requestId }, deadline) => {
        calls.push([side, 'search', now, deadline]);
        now += 6000;
        const page = { scope: 'local', records: [record], cursor: null };
        return mode ? { ...page, mode, requestId } : page;
      }),
      read: reader('read'),
      readBatch: reader('readBatch'),
    };
  }

  const channels = { local: channel('local', a, b), remote: channel('remote', b, a) };
  // Neither reply is released until both requests have had a turn to start.
  async function verifyParallel(pending, method, search) {
    await nextTurn();
    const at = search ? 6100 : 100;
    const deadline = search ? 8100 : 3100;
    const input = method === 'read' ? key : { keys: [key] };
    gate.resolve();
    assert.deepEqual(calls, [
      ...(search ? [['local', 'search', 100, 8100]] : []),
      ['local', method, at, deadline, input],
      ['remote', method, at, deadline, input],
    ]);
    return pending;
  }
  return { channels, key, record, verifyParallel };
}

for (const people of [false, true]) {
  const method = people ? 'readBatch' : 'read';
  test(`pair ${method} uses only the two seconds left after local search`, async t => {
    const { channels, record, verifyParallel } = fixture(t);
    const pending = people
      ? createPeopleFinder(channels).find({ must: [['京都']] })
      : createPairFinder(channels).find({ terms: ['京都'] });
    const result = await verifyParallel(pending, method, true);
    assert.equal(result.status, 'found');
    assert.deepEqual(result.records, [record]);
  });
}

test('standalone checkPair keeps the three-second read limit', async t => {
  const { channels, key, record, verifyParallel } = fixture(t);
  const result = await verifyParallel(checkPair(channels, key), 'read', false);
  assert.deepEqual(result, { status: 'active', confirmed: true, record });
});
