import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { verifyProof } from '../../../core/display.mjs';
import { createOwner, signPost } from '../../../core/index.mjs';
import { checkPair, joinNetwork } from '../../index.mjs';
import { authority } from './display-signer.mjs';
import { post, query, sites, terms } from './sites.mjs';

const cases = [
  ['HTTP', 'find', 'stable'],
  ['MCP', 'find', 'proof expires'],
  ['HTTP', 'lookup', 'post expires'],
  ['MCP', 'lookup', 'withdrawal'],
];

async function mixedPage(t, transport, variant) {
  const order = [];
  const proofs = new Map();
  const nodes = await sites(t, [
    { neighbors: [1, 3], display(record) {
      order.push(record.body.id);
      return proofs.get(record.signature) ?? null;
    } },
    { peer: 2, batchRead: true }, { peer: 1, batchRead: true },
    { peer: 4, batchRead: true }, { peer: 3, batchRead: true },
  ]);
  const [entry, a, b, c, d] = nodes;
  const first = authority(a.pair);
  const second = authority(c.pair, 'http://127.0.0.1:2');
  const allowed = new Set(nodes.map(site => site.node));
  const network = await joinNetwork(entry.node + (transport === 'MCP' ? '/mcp' : '/'), {
    allowNode: async node => allowed.has(node),
    displays: [first.pin, second.pin],
  });

  const author = createOwner();
  const now = Date.now();
  const records = new Map();
  function add(left, right, record) {
    left.directory.submit(record);
    right.directory.merge({ record });
    entry.index.merge({ record });
    records.set(record.body.id, record);
    return record;
  }
  const keep = add(a, b, post(a, undefined, { id: 'keep' }));
  const blocked = add(a, b, post(a, undefined, { id: 'blocked' }));
  const change = add(c, d, post(c, author, {
    id: 'change', expiresAt: variant === 'post expires' ? now + 7000 : null,
  }));
  add(a, b, post(a, undefined, { id: 'left' }));
  add(c, d, post(c, undefined, { id: 'right' }));
  proofs.set(keep.signature, first.sign([keep], 10, now)[0]);
  proofs.set(blocked.signature, false);
  // The normal 30 s seal has about 7 s left in this one case.
  const issued = variant === 'proof expires' ? now - 23_000 : now;
  const proof = second.sign([change], 20, issued)[0];
  proofs.set(change.signature, proof);

  // Resolve before starting the clock and counting the search's own reads.
  const channels = variant === 'withdrawal' && await network.resolve(change);
  async function withdraw() {
    const { owner, id, pair } = change.body;
    c.directory.submit(signPost({ action: 'withdraw', owner, id, pair, version: 2 }, author.privateKey));
    const result = await checkPair(channels, { owner, id });
    assert.equal(result.status, 'withdrawn');
    assert.equal(result.confirmed, false);
    assert.ok(result.record === null);
  }
  return { nodes, order, network, records, proofs, withdraw, pin: second.pin, change, proof };
}

// Keep the real wire bytes, including the gateway's MCP envelope. Hold only
// the completed response, never the request, the directory or a client clock.
function observe(t, { nodes, order }, transport) {
  const [entry, , b, , d] = nodes;
  const baseline = nodes.map(({ reads, requests }) => ({ reads, requests }));
  const slowStarted = Promise.withResolvers();
  const reads = [];
  const timers = [];
  t.after(() => timers.forEach(clearTimeout));
  const trace = { baseline, slowStarted: slowStarted.promise, reads };
  const elapsed = () => performance.now() - trace.start;
  const searchPath = transport === 'MCP' ? '/mcp' : '/v6/search';

  for (const site of nodes) {
    site.server.prependListener('request', (req, res) => {
      if (req.url !== (site === entry ? searchPath : '/v1/read')) return;
      const end = res.end.bind(res);
      res.end = (...args) => {
        function hold(until, onRelease) {
          timers.push(setTimeout(() => {
            onRelease();
            if (!res.destroyed) end(...args);
          }, Math.max(0, until - elapsed())));
          return res;
        }
        if (site === entry) {
          // Respect actual ranking and rotation. For serial lookup, leave
          // the slow group until last so it receives the remaining budget.
          [trace.fast, trace.slow] = order.filter(id => id === 'left' || id === 'right');
          return hold(6000, () => { trace.searchMs = elapsed(); });
        }
        const reply = JSON.parse(args[0]);
        const batch = Array.isArray(reply.items);
        const rows = batch ? reply.items : [reply];
        for (const row of rows) {
          reads.push({ site, batch, id: row.record?.body.id, status: row.status, ms: elapsed() });
        }
        if ((site === b || site === d) && rows[0]?.record?.body.id === trace.slow) {
          trace.waitingAt = Date.now();
          res.once('close', () => {
            if (!res.writableFinished) trace.cancelMs = elapsed();
          });
          slowStarted.resolve(true);
          return hold(8850, () => { trace.lateMs = elapsed(); });
        }
        return end(...args);
      };
    });
  }
  return trace;
}

function checkReads({ nodes }, trace, method, withdrawal) {
  const [entry] = nodes;
  assert.equal(entry.searches, 1);
  assert.equal(entry.requests - trace.baseline[0].requests, 1);
  for (const [i, site] of nodes.entries()) {
    assert.equal(site.localSearches, 0);
    if (site === entry) continue;
    assert.equal(site.searches, 0);
    const extra = withdrawal && i >= 3 ? 1 : 0;
    assert.equal(site.requests - trace.baseline[i].requests, 1 + extra);
    assert.equal(site.reads - trace.baseline[i].reads, 1 + extra);
    const seen = trace.reads.filter(row => row.site === site);
    assert.equal(seen.length, 1 + extra);
    const wanted = i <= 2 ? 'left' : 'right';
    const live = seen.find(row => row.id === wanted);
    assert.ok(live && live.status === 'active' && live.batch === (method === 'find'));
    assert.ok(live.ms >= trace.searchMs && live.ms < trace.elapsedMs);
    if (extra) {
      assert.ok(seen.some(row => row.id === 'change' && !row.batch
        && row.status === (i === 3 ? 'withdrawn' : 'active')));
    }
  }
}

function checkPage(page, fixture, trace, method, variant) {
  const { order, records, proofs, change, pin, proof } = fixture;
  assert.equal(page.status, 'partial');
  assert.ok(page.cursor === null);
  if (method === 'find') assert.equal(page.incomplete, true);
  assert.equal(order.length, 5);
  assert.equal(new Set(order).size, 5);
  assert.ok(order.every(id => records.has(id)));
  // The changing hit really did qualify when the slow read was started.
  verifyProof(pin, change, proof, trace.waitingAt);
  if (variant.endsWith('expires')) {
    const until = Math.min(change.body.expiresAt ?? Infinity, proof.seal.body.until);
    assert.ok(trace.waitingAt < until && until <= trace.endedAt);
  }
  const expected = order.filter(id => id === 'keep' || id === trace.fast
    || (id === 'change' && variant === 'stable'));
  assert.equal(page.records.length, expected.length);
  assert.equal(page.evidence.length, expected.length);
  for (const [i, id] of expected.entries()) {
    const record = records.get(id);
    assert.ok(isDeepStrictEqual(page.records[i], record));
    const seal = proofs.get(record.signature)?.seal.body;
    const display = seal && { at: seal.at, until: seal.until, tip: seal.tip };
    assert.ok(isDeepStrictEqual(page.evidence[i].display, display));
  }
}

test('G10 mixed pages share the first search deadline', { concurrency: 4 }, async t => {
  await Promise.all(cases.map(([transport, method, variant]) =>
    t.test([transport, method, variant].join(' '), { timeout: 16_000 }, async t => {
      const fixture = await mixedPage(t, transport, variant);
      const trace = observe(t, fixture, transport);
      const withdrawal = variant === 'withdrawal';
      const input = method === 'find' ? query : terms;
      trace.start = performance.now();
      const pending = fixture.network[method]({ ...input, limit: 5 }).then(page => {
        trace.elapsedMs = performance.now() - trace.start;
        trace.endedAt = Date.now();
        return page;
      });
      if (withdrawal) {
        assert.ok(await Promise.race([trace.slowStarted, pending.then(() => false)]));
        await fixture.withdraw();
        assert.ok(trace.endedAt === undefined);
      }
      const page = await pending;
      const snapshot = structuredClone(page);
      const { searchMs, elapsedMs } = trace;
      assert.ok(searchMs >= 5850 && searchMs < 6900);
      assert.ok(elapsedMs >= 7500 && elapsedMs < 8650);
      assert.ok(trace.waitingAt && !trace.lateMs);
      checkPage(page, fixture, trace, method, variant);
      await sleep(Math.max(0, trace.start + 9000 - performance.now()));
      t.diagnostic(JSON.stringify({
        searchMs: Math.round(searchMs), elapsedMs: Math.round(elapsedMs), cancelMs: Math.round(trace.cancelMs),
        kept: page.records.length, readKeys: trace.reads.length, independentReads: withdrawal ? 2 : 0,
      }));
      assert.ok(trace.cancelMs >= 7500 && trace.cancelMs < 8650);
      assert.ok(trace.lateMs > elapsedMs);
      assert.ok(isDeepStrictEqual(page, snapshot));
      checkReads(fixture, trace, method, withdrawal);
    })
  ));
});
