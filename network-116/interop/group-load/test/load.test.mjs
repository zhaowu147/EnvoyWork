// Driver checks only. No simulated page contributes to a load report.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runClock, schedule } from '../clock.mjs';
import { classify, tracker, traffic } from '../pages.mjs';
import { options, verdict } from '../run.mjs';

test('full open-loop plan touches both conditions in all stages and respects binding budgets', () => {
  const slots = schedule({ rate: 60, seconds: 130 });
  assert.equal(slots.length, 7800);
  for (const [id, slot] of slots.entries()) {
    assert.equal(slot.at, id * 1000 / 60);
    assert.equal(slot.phase, id < 2580 ? 'stable' : id < 5160 ? 'outage' : 'recovery');
  }
  for (const phase of ['stable', 'outage', 'recovery']) {
    const group = slots.filter(slot => slot.phase === phase);
    const hot = group.filter(slot => slot.kind === 'hot');
    assert.equal(hot.length * 2, group.length);
    assert.ok(hot.every(slot => !slot.block && !slot.term));
    assert.equal(new Set(group.map(slot => slot.block * 8 + slot.term)).size, 129);
  }
  for (let i = 0; i < 8; i++) assert.equal(slots.filter(slot => slot.client === i).length, 975);
});

test('argument errors stop before starting services and never echo input', () => {
  const flags = ['--server', 's', '--assistant', 'a'];
  assert.equal(options(flags).rate, 6);
  for (const extra of [['--seconds', '2'], ['--seconds', '131'], ['--rate', '61'],
    ['--rate', '6', '--rate', '6'], ['--origin', 'external']]) {
    assert.throws(() => options([...flags, ...extra]));
  }
  const file = fileURLToPath(new URL('../run.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [file, ...flags, '--rate', 'private-value'], {
    env: {}, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 1);
  assert.equal(child.stderr, '');
  assert.ok(!child.stdout.includes('private-value'));
  assert.equal(JSON.parse(child.stdout).step, 'options');
});

test('complete requires the exact version, current proof or real dual reads and one index search', () => {
  const expected = Array.from({ length: 5 }, (_, n) => ({ body: { n, version: 2 }, signature: n }));
  const proof = { display: { at: 1, until: 30_001, tip: 1 } };
  const page = {
    status: 'found', cursor: null, scope: 'mesh', coverage: 'local', node: 'i',
    records: expected, evidence: [{}, {}, proof, proof, proof],
  };
  const inspect = (patch = {}, reads = 2, searches = 1, now = 10) => {
    const row = traffic();
    row.searches = searches;
    row.searchBytes = 1;
    row.groups[0].a = 2;
    row.groups[0].b = reads;
    return classify({ ...page, ...patch }, expected, 'i', row, now);
  };
  assert.equal(inspect(), 'complete');
  assert.equal(inspect({}, 1), 'wrong');
  assert.equal(inspect({}, 2, 2), 'wrong');
  assert.equal(inspect({}, 2, 1, 30_001), 'wrong');
  const records = structuredClone(expected);
  records[2].body.version--;
  assert.equal(inspect({ records }), 'wrong');
  assert.equal(inspect({ records: expected.with(2, expected[1]) }), 'wrong');
  const short = { records: expected.slice(2), evidence: page.evidence.slice(2) };
  assert.equal(inspect(short), 'wrong');
  assert.equal(inspect({ ...short, status: 'partial' }), 'partial');
  assert.equal(inspect({ status: 'capacity', records: [], evidence: [] }), 'capacity');
});

test('actual overlapping loopback requests are attributed to their own find', async () => {
  await using stack = new AsyncDisposableStack();
  async function serve() {
    const server = stack.use(createServer((req, res) => {
      res.setHeader('Content-Length', '2');
      res.end('{}');
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  const index = await serve();
  const a = await serve();
  const b = await serve();
  const query = tracker(stack, { index, groups: [{ a, b }] });
  const read = url => new Promise((resolve, reject) => {
    get(url, { agent: false }, response => response.on('end', resolve).resume()).on('error', reject);
  });
  const rows = [traffic(), traffic()];
  await Promise.all(rows.map((row, i) => query(row, {
    async find() {
      await read(index + '/v6/search');
      await delay(i ? 1 : 5);
      await read((i ? b : a) + '/v1/read');
    },
  }, 'sample')));
  for (const [i, row] of rows.entries()) {
    assert.equal(row.searches, 1);
    assert.equal(row.searchBytes, 2);
    assert.equal(row.groups[0].readBytes, 2);
    assert.equal(row.groups[0].a, 1 - i);
    assert.equal(row.groups[0].b, i);
  }
});

test('blocked work leaves busy and cancelled slots, drains started work without replacement', async () => {
  const report = {};
  const controller = new AbortController();
  const { signal } = controller;
  const gate = Promise.withResolvers();
  let count = 0;
  const timer = setTimeout(() => {
    controller.abort();
    gate.resolve();
  }, 3000);
  try {
    await assert.rejects(runClock({ rate: 60, seconds: 130 }, report, {
      signal, background: [], transition: async () => {},
      async work() {
        if (++count === 8) setTimeout(() => {
          controller.abort();
          gate.resolve();
        }, 100);
        await gate.promise;
        return { status: 'capacity', row: traffic() };
      },
    }), { name: 'AbortError' });
  } finally {
    clearTimeout(timer);
  }
  const q = report.queries;
  assert.equal(report.peakActive, 8);
  assert.equal(q.started, 8);
  assert.equal(q.capacity, q.started);
  assert.equal(q.notStarted, q.planned - q.started);
  assert.ok(q.missed.busy && q.missed.cancelled);
  assert.equal(verdict(report), 'measuredWithLoss');
});

test('a successful page count alone cannot hide missing fallback or healthy-group reads', () => {
  const stable = { hot: { proofPages: 1 }, spread: { proofPages: 1 }, fallbackPages: 0 };
  const outage = { fallbackPages: 0 };
  const recovery = { proofPages: 1 };
  const queries = { planned: 4, started: 4, complete: 4, otherMix: 0, wire: { searches: 4 } };
  const report = { queries, phases: { stable, outage, recovery }, continuous: true };
  assert.equal(verdict(report), 'measuredWithLoss');
  outage.fallbackPages++;
  assert.equal(verdict(report), 'complete');
  queries.otherMix++;
  assert.equal(verdict(report), 'measuredWithLoss');
});
