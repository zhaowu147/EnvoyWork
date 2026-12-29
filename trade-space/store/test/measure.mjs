// Run separately with node --test store/test/measure.mjs. No pre-existing state is used.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { newId } from '../../protocol/client.mjs';
import { fixture, get, list, say } from './support.mjs';

test('one planning day of small spaces and one full attachment budget', async t => {
  const { owner, peer, reviewer, provider, dir, joinPair, call, reopen } = await fixture(t);
  const databaseBytes = () => statSync(join(dir, 'trade.sqlite')).size;
  const elapsed = start => Math.round(performance.now() - start);
  const start = performance.now();
  let space;
  for (let i = 0; i < 1000; i++) {
    space = await joinPair(i % 2 ? 'buyer' : 'seller');
    await call(peer, say(space, 'Can you translate this guide?'));
  }
  const sample = { spaces: 1000, writes: 4000, elapsedMs: elapsed(start), databaseBytes: databaseBytes() };
  let after = '';
  let pages = 0;
  let count = 0;
  do {
    const page = await call(owner, list(after));
    count += page.spaces.length;
    pages++;
    after = page.next;
  } while (after && pages < 26);
  assert.equal(count, 1000);
  assert.equal(pages, 25);
  assert.equal(after, null);

  const file = newId();
  const content = Buffer.alloc(1024 ** 2, 0xa5).toString('base64');
  const upload = { op: 'put', space, file, name: 'data.bin', content };
  const writing = performance.now();
  for (let base = 0; base < 64; base++) {
    const result = await call(owner, { ...upload, base });
    assert.equal(result.version, base + 1);
  }
  const writeMs = elapsed(writing);
  await assert.rejects(call(peer, { ...upload, base: 64, content: 'AQ==' }), { code: 'LIMIT' });

  const reopening = performance.now();
  assert.equal(reopen(), provider);
  const reopenMs = elapsed(reopening);
  for (const version of [1, 64]) {
    const verified = await call(reviewer, get(space, file, version));
    assert.ok(verified.content === content);
  }
  assert.equal((await call(owner, { op: 'close', space })).seq, 69);
  t.diagnostic(JSON.stringify({ ...sample, pages, versions: 64, writeMs, reopenMs, afterBytes: databaseBytes() }));
});
