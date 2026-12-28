import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { createFinder } from '../index.mjs';

function scenario() {
  const { owner, privateKey } = createOwner();
  const id = 'inn';
  const post = (version, text = '京都民宿', expiresAt = null) => signPost({
    action: 'publish', owner, id, version, text, expiresAt,
    keywords: [], audience: 'public', contact: false,
  }, privateKey);
  const withdraw = version => signPost({ action: 'withdraw', owner, id, version }, privateKey);

  let records;
  let reply;
  const finder = createFinder({
    channel: {
      node: 'https://example.test',
      async search() {
        return { scope: 'local', records, cursor: null };
      },
      async read() {
        return { scope: 'local', ...reply };
      },
    },
  });

  function find(hit, record = hit, status = 'active') {
    records = Array.isArray(hit) ? hit : [hit];
    reply = { status, record };
    return finder.find({ terms: ['京都'] });
  }
  return { post, withdraw, find };
}

async function excluded(result) {
  const page = await result;
  assert.equal(page.status, 'partial');
  assert.deepEqual(page.records, []);
}

test('a matching newer read replaces the hit and prevents later replay', async () => {
  const { post, find } = scenario();
  const first = post(1);
  const second = post(2, '京都旅馆');
  assert.deepEqual((await find(first, second)).records, [second]);
  await excluded(find(first));
});

test('a verified newer version outranks a stale read even when unusable', async () => {
  for (const change of ['moved', 'expired', 'stale-read']) {
    const { post, find } = scenario();
    const first = post(1);
    if (change === 'moved') await excluded(find(first, post(2, '大阪民宿')));
    if (change === 'expired') await excluded(find(first, post(2, '京都民宿', 1)));
    if (change === 'stale-read') await excluded(find(post(2), first));
    await excluded(find(first));
  }
});

test('an invalid signature cannot advance the known version or force a conflict', async () => {
  const { post, find } = scenario();
  const first = post(1);
  const forged = { ...first, body: { ...first.body, version: 99 } };
  await excluded(find(first, forged));
  await excluded(find({ ...first, body: { ...first.body, text: '京都改写' } }));
  assert.deepEqual((await find(first)).records, [first]);
});

test('two signed variants in one batch invalidate both until a higher version', async () => {
  const { post, find } = scenario();
  const first = post(1);
  const other = post(1, '京都旅馆');
  await excluded(find([first, other], first));
  await excluded(find(first));
  await excluded(find(other));
  const resolved = post(2);
  assert.deepEqual((await find(resolved)).records, [resolved]);
});

test('a directory conflict prevents reuse of the same version', async () => {
  const { post, find } = scenario();
  const first = post(1);
  await excluded(find(first, null, 'conflict'));
  await excluded(find(first));
  const resolved = post(2);
  assert.deepEqual((await find(resolved)).records, [resolved]);
});

test('a signed withdrawal prevents resurrection even at a higher version', async () => {
  const { post, withdraw, find } = scenario();
  const first = post(1);
  await excluded(find(first, withdraw(2), 'withdrawn'));
  await excluded(find(first));
  await excluded(find(post(3)));
});
