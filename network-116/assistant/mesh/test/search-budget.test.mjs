import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { callWithDeadline } from '../../finder/index.mjs';
import { displayPolicy } from '../display.mjs';
import { joinNetwork } from '../index.mjs';
import { authority } from './display-signer.mjs';
import { post, query, sites, terms, unavailable } from './sites.mjs';

// Advance the monotonic clock inside a synchronous host decision, before any
// scheduled timeout can run. No address, action or wire field is substituted.
function clock(t) {
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  return ms => { elapsed += ms; };
}

for (const route of ['/', '/mcp']) {
  test('host permission is bounded independently of the longer first search on ' + route, async t => {
    const [entry] = await sites(t, [{}]);
    const advance = clock(t);
    let lag = 0;
    let answer = true;
    const network = await joinNetwork(entry.node + route, {
      allowNode() { advance(lag); return answer; },
    });
    const before = entry.requests;
    lag = 1001;
    assert.equal((await network.find(query)).status, 'unavailable');
    assert.equal((await network.lookup(terms)).status, 'unavailable');
    lag = 0;
    answer = false;
    assert.equal((await network.lookup(terms)).status, 'unavailable');
    assert.equal(entry.requests, before);
    answer = true;
    assert.equal((await network.find(query)).status, 'empty');
    assert.equal(entry.searches, 1);
  });

  test('guarded native search deducts permission time on ' + route, { timeout: 6000 }, async t => {
    const [entry] = await sites(t, [{ peer: 1 }, { peer: 0 }]);
    const advance = clock(t);
    let lag = 0;
    const network = await joinNetwork(entry.node + route, {
      allowNode() { advance(lag); return true; },
    });
    const { local } = await network.select();
    assert.ok(local.node === entry.node);
    // Use the internal absolute deadline without the finder's outer race.
    // A lost deadline would make these actual responses appear successful.
    for (const action of ['search', 'meshSearch']) {
      const before = entry.requests;
      lag = 550;
      await assert.rejects(callWithDeadline(local, action, terms, performance.now() + 400), unavailable);
      assert.equal(entry.requests, before);
      let cancelled = false;
      const closed = Promise.withResolvers();
      entry.server.prependOnceListener('request', (_req, res) => {
        const end = res.end.bind(res);
        // Hold just this HTTP response beyond the remaining 250 ms.
        res.end = (...args) => {
          const release = setTimeout(() => end(...args), 550);
          res.once('close', () => {
            clearTimeout(release);
            cancelled = !res.writableFinished;
            closed.resolve();
          });
          return res;
        };
      });
      await assert.rejects(callWithDeadline(local, action, terms, performance.now() + 800), unavailable);
      await closed.promise;
      assert.ok(cancelled);
      assert.equal(entry.requests, before + 1);
      lag = 0;
      assert.equal((await local[action](terms)).records.length, 0);
      assert.equal(entry.requests, before + 2);
    }
  });
}

test('four pending permissions occupy the slots without a search queue', { timeout: 4000 }, async t => {
  const [entry] = await sites(t, [{}]);
  const gate = Promise.withResolvers();
  const busy = Promise.withResolvers();
  let hold = false;
  let permissions = 0;
  const network = await joinNetwork(entry.node, {
    allowNode() {
      if (!hold) return true;
      if (++permissions === 4) busy.resolve();
      return gate.promise;
    },
  });
  hold = true;
  const pending = Array.from({ length: 4 }, () => network.find(query));
  await busy.promise;
  try {
    assert.equal((await network.find(query)).status, 'capacity');
    assert.equal((await network.lookup(terms)).status, 'unavailable');
    assert.equal(permissions, 4);
    assert.equal(entry.searches, 0);
  } finally {
    hold = false;
    gate.resolve(true);
  }
  assert.ok((await Promise.all(pending)).every(page => page.status === 'empty'));
  assert.equal((await network.lookup(terms)).status, 'empty');
  assert.equal(entry.searches, 5);
});

test('finish local verification of a timely page including a later root and veto after the network cutoff', async t => {
  const group = n => authority(randomBytes(32).toString('base64url'), 'http://127.0.0.1:' + n);
  const first = group(1);
  const second = group(2);
  const rows = [post(first.pin), post(second.pin), post(first.pin), post(second.pin)];
  const newer = first.sign([rows[0], rows[2]], 3);
  const proofs = [first.sign([rows[0]])[0], second.sign([rows[1]])[0], newer[1], false];
  let time = 0;
  t.mock.method(performance, 'now', () => time++);
  const policy = displayPolicy({ displays: [first.pin, second.pin] });
  const deadline = time + 3;
  const page = await policy.search(async () => {
    assert.ok(time < deadline);
    return { records: rows, proofs };
  }, {}, deadline);
  assert.ok(page && time >= deadline);
  assert.equal(policy.offer(rows[3]), false);
  const usable = rows.map(row => policy.current(row.body.pair, policy.offer(row)));
  assert.deepEqual(usable, [false, true, true, false]);
});
