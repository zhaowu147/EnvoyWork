import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, signPost } from '../../../core/index.mjs';
import { fixture as chatFixture } from '../../chat/test/fixture.mjs';
import { checkPair } from '../../pair/index.mjs';
import { joinNetwork } from '../index.mjs';
import { authority } from './display-signer.mjs';
import { permitted, post, query, sites, terms } from './sites.mjs';

async function groups(t, { online = true, batch = [true, true], ids = [['same'], ['same']] } = {}) {
  const paths = new Map();
  const order = [];
  const [entry, a, b, c, d] = await sites(t, [
    { neighbors: online ? [1, 3] : [], display(record) {
      order.push(record.signature);
      return paths.get(record.signature) ?? null;
    } },
    { peer: 2, batchRead: batch[0] }, { peer: 1, batchRead: batch[0] },
    { peer: 4, batchRead: batch[1] }, { peer: 3, batchRead: batch[1] },
  ]);
  const author = createOwner();
  function group(left, right, groupIds, number) {
    const { pin, sign } = authority(left.pair, 'http://127.0.0.1:' + number);
    const rows = groupIds.map(id => post(left, author, { id }));
    for (const record of rows) {
      left.directory.submit(record);
      right.directory.merge({ record });
      entry.index.merge({ record });
    }
    function issue(tip, at) {
      const proofs = sign(rows, tip, at);
      rows.forEach((r, i) => paths.set(r.signature, proofs[i]));
      return proofs;
    }
    const proofs = issue(number === 1 ? 100 : rows.length);
    return { left, right, rows, pin, sign, issue, proofs };
  }
  const first = group(a, b, ids[0], 1);
  const second = group(c, d, ids[1], 2);
  const options = { ...permitted, displays: [first.pin, second.pin] };
  const people = { ...query, owner: author.owner, limit: 20 };
  const posts = { ...terms, limit: 20 };
  return {
    entry, first, second, paths, order, options, author, people, posts,
    reads: () => [a, b, c, d].map(site => site.reads),
    outside: () => [a, b, c, d].reduce((sum, s) => sum + s.searches + s.localSearches, 0),
  };
}

function only(page, row, tip) {
  assert.equal(page.status, 'partial');
  assert.ok(page.records.length === 1 && page.records[0].signature === row.signature);
  assert.equal(page.evidence.length, 1);
  assert.equal(page.evidence[0].display?.tip, tip);
}

test('duplicate W origins cannot stand for different original groups, including a contrary v7 grant', async t => {
  const { entry, first, second, options } = await groups(t);
  const contrary = { ...second.pin, node: first.pin.node };
  const { node, pair, stamp } = contrary;
  for (const config of [
    { ...options, displays: [first.pin, contrary] },
    { ...options, witnesses: [{ node, pair, stamp }] },
  ]) await assert.rejects(joinNetwork(entry.node, config), { code: 'INVALID_INPUT' });
  assert.equal(entry.requests, 0);
});

for (const route of ['/', '/mcp']) {
  test('same owner and ID keep distinct evidence, ordering, cursors and vetoes on ' + route, async t => {
    const f = await groups(t, { online: false });
    const { first, second, options, entry, order, paths, people, posts } = f;
    const network = await joinNetwork(entry.node + route, options);
    const one = first.rows[0];
    const two = second.rows[0];
    for (const [method, params] of [['find', people], ['lookup', posts]]) {
      order.length = 0;
      const before = entry.searches;
      const both = await network[method](params);
      assert.equal(both.status, 'found');
      assert.equal(entry.searches - before, 1);
      assert.ok(both.records.length === 2 && both.records.every((r, i) => r.signature === order[i]));
      assert.ok(both.records.every(r => r.body.owner === one.body.owner && r.body.id === one.body.id));
      assert.deepEqual(both.records.map((r, i) => both.evidence[i].display.tip ===
        (r.body.pair === first.pin.pair ? 100 : 1)), [true, true]);
      const start = await network[method]({ ...params, limit: 1 });
      assert.ok(start.cursor);
      const tail = await network[method]({
        ...params, limit: 1, cursor: start.cursor,
        ...(method === 'find' ? { requestId: start.requestId } : {}),
      });
      assert.equal(tail.records.length, 1);
      assert.ok(start.records[0].signature !== tail.records[0].signature);
      assert.equal(entry.searches - before, 3);
    }
    first.issue(101);
    assert.equal((await network.find(people)).records.length, 2);
    paths.set(one.signature, first.proofs[0]);
    only(await network.lookup(posts), two, 1);
    // A valid signed fork in the first group cannot poison the other root.
    const fork = first.sign([post(first.left), one], 101);
    paths.set(one.signature, fork[1]);
    only(await network.find(people), two, 1);
    await network.refresh();
    first.issue(101);
    only(await network.lookup(posts), two, 1);
    first.issue(102);
    paths.set(two.signature, false);
    only(await network.find(people), one, 102);
    second.issue(2);
    assert.equal((await network.lookup(posts)).records.length, 2);
    assert.deepEqual(f.reads(), [0, 0, 0, 0]);
    assert.equal(f.outside(), 0);
  });

  test('a limited first group cannot cancel later live keys or consult vetoed originals via ' + route, async t => {
    const f = await groups(t, { batch: [false, true], ids: [['a', 'b', 'c'], ['d', 'e', 'f']] });
    const { first, second, entry, options, people, posts, paths, order } = f;
    const network = await joinNetwork(entry.node + route, options);
    for (const row of first.rows) paths.delete(row.signature);
    // One wrong path needs a live read, one explicit veto must never be read.
    paths.set(second.rows[0].signature, second.proofs[1]);
    paths.set(second.rows[1].signature, false);
    const limit = () => { throw Object.assign(new Error('CAPACITY'), { code: 'CAPACITY' }); };
    first.left.directory = { ...first.left.directory, read: limit };
    for (const [method, input] of [['find', people], ['lookup', posts]]) {
      const before = f.reads();
      order.length = 0;
      const result = await network[method](input);
      if (method === 'find') assert.ok(order[0] === first.rows[0].signature);
      assert.equal(result.status, 'partial');
      if (method === 'find') assert.equal(result.code, 'CAPACITY');
      assert.equal(result.records.length, 2);
      const expected = order.filter(sig => sig === second.rows[0].signature || sig === second.rows[2].signature);
      assert.ok(result.records.every((row, i) => row.signature === expected[i]));
      assert.ok(result.records.every((row, i) => row.signature === second.rows[0].signature
        ? !result.evidence[i].display : result.evidence[i].display?.tip === 3));
      assert.deepEqual(f.reads().map((n, i) => n - before[i]), [1, 1, 1, 1]);
    }
    assert.equal(entry.searches, 2);
    assert.equal(f.outside(), 0);
  });

  test('an unapproved signer never grants trust and only its own keys may fall back on ' + route, async t => {
    const f = await groups(t);
    const { entry, first, second, people, posts } = f;
    const options = { ...permitted, displays: [second.pin] };
    const network = await joinNetwork(entry.node + route, options);
    for (const [method, input] of [['find', people], ['lookup', posts]]) {
      const result = await network[method](input);
      assert.equal(result.status, 'found');
      assert.equal(result.records.length, 2);
      assert.ok(result.records.every((r, i) => r.body.pair === second.pin.pair
        ? result.evidence[i].display?.tip === 1 : !result.evidence[i].display));
    }
    assert.deepEqual(f.reads(), [2, 2, 0, 0]);
    const denyFirst = await joinNetwork(entry.node + route, {
      ...options, allowNode: node => node !== first.left.node && node !== first.right.node,
    });
    only(await denyFirst.find(people), second.rows[0], 1);
    only(await denyFirst.lookup(posts), second.rows[0], 1);
    assert.deepEqual(f.reads(), [2, 2, 0, 0]);
    assert.equal(f.outside(), 0);
  });

  test('a slow first group gives the next group a turn before asking for another key on ' + route, async t => {
    const f = await groups(t, { batch: [false, false], ids: [['a', 'b', 'c'], ['d', 'e', 'f']] });
    const { first, second, entry, options, people, posts, paths, order } = f;
    paths.clear();
    const turns = [];
    let slow;
    const network = await joinNetwork(entry.node + route, {
      ...options,
      async allowNode(node) {
        if (!order.length) return true;
        // Use the actual first index hit, including when lookup orders the
        // two groups differently. Delay and deny one end only after discovery.
        slow ??= first.rows.some(r => r.signature === order[0]) ? first : second;
        if (node === slow.left.node) {
          turns.push(1);
          await delay(25);
          return false;
        }
        if (node === first.left.node || node === second.left.node) turns.push(2);
        return true;
      },
    });
    for (const [method, input] of [['find', people], ['lookup', posts]]) {
      order.length = turns.length = 0;
      slow = undefined;
      const result = await network[method](input);
      assert.deepEqual(turns.slice(0, 2), [1, 2]);
      assert.equal(result.status, 'partial');
      const expected = order.filter(sig => !slow.rows.some(r => r.signature === sig));
      assert.equal(result.records.length, 3);
      assert.ok(result.records.every((r, i) => r.signature === expected[i]));
      assert.ok(result.evidence.every(e => !e.display));
    }
    assert.equal(entry.searches, 2);
    assert.equal(f.outside(), 0);
  });
}

test('a refusal in the first five-key batch does not stop the other group’s remaining batches', async t => {
  const names = (n, prefix) => Array.from({ length: n }, (_, i) => prefix + String(i).padStart(2, '0'));
  const f = await groups(t, { ids: [names(11, 'a'), names(6, 'b')] });
  const { first, second, paths, entry, options, people } = f;
  paths.clear();
  first.left.directory = { ...first.left.directory, read() {
    throw Object.assign(new Error('CAPACITY'), { code: 'CAPACITY' });
  } };
  const network = await joinNetwork(entry.node, options);
  const before = [first.left, first.right, second.left, second.right].map(s => s.requests);
  const result = await network.find(people);
  assert.equal(result.status, 'partial');
  assert.equal(result.code, 'CAPACITY');
  assert.equal(result.records.length, 6);
  assert.ok(result.records.every((r, i) => r.signature === second.rows[i].signature));
  assert.deepEqual([first.left, first.right, second.left, second.right].map((s, i) => s.requests - before[i]),
    [1, 1, 2, 2]);
  assert.deepEqual(f.reads(), [1, 5, 6, 6]);
  assert.equal(entry.searches, 1);
  assert.equal(f.outside(), 0);
});

test('separate validity windows and tips cannot extend the other group on refresh', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { first, second, entry, paths, options, people, posts } = await groups(t, { online: false });
  first.issue(101, now - 20_000);
  const network = await joinNetwork(entry.node, options);
  assert.equal((await network.find(people)).records.length, 2);
  t.mock.timers.tick(10_000);
  second.issue(2);
  await network.refresh();
  only(await network.lookup(posts), second.rows[0], 2);
  first.issue(102);
  paths.set(second.rows[0].signature, second.proofs[0]);
  only(await network.find(people), first.rows[0], 102);
  // A proof from the wrong instance is not a signed progress update.
  paths.set(second.rows[0].signature, second.sign(second.rows, 500, Date.now(), {
    ...second.pin, stamp: first.pin.stamp,
  })[0]);
  only(await network.lookup(posts), first.rows[0], 102);
  second.issue(3);
  assert.equal((await network.find(people)).records.length, 2);
});

for (const method of ['find', 'lookup']) {
  test(method + ' rechecks overlapping withdrawal by original group even for identical owner and ID', async t => {
    const f = await groups(t);
    const { entry, first, second, author, paths, people, posts, options } = f;
    const firstRow = first.rows[0];
    const secondRow = second.rows[0];
    paths.delete(secondRow.signature);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let pause = false;
    const network = await joinNetwork(entry.node + '/mcp', {
      ...options, async allowNode(node) {
        if (pause && node === second.left.node) {
          started.resolve();
          await release.promise;
        }
        return true;
      },
    });
    const channels = await network.resolve(firstRow);
    assert.ok(channels.local.pair === first.pin.pair);
    pause = true;
    const pending = method === 'find' ? network.find(people) : network.lookup(posts);
    await started.promise;
    try {
      const { pair, owner, id } = firstRow.body;
      first.left.directory.submit(signPost({ pair, owner, id, action: 'withdraw', version: 2 }, author.privateKey));
      const state = await checkPair(channels, { owner, id });
      assert.equal(state.status, 'withdrawn');
      assert.equal(state.confirmed, false);
    } finally { release.resolve(); }
    only(await pending, secondRow, undefined);
    pause = false;
    await network.refresh();
    second.issue(2);
    only(await network.lookup(posts), secondRow, 2);
    await assert.rejects(network.resolve(firstRow), { code: 'INVALID_RECORD' });
    const oldReads = f.reads();
    const other = await network.resolve(secondRow);
    assert.ok(other.local.pair === second.pin.pair && other.remote.pair === second.pin.pair);
    assert.deepEqual(f.reads().map((n, i) => n - oldReads[i]), [0, 0, 1, 1]);
  });
}

test('two valid search proofs do not authorize a new question through an unrelated or withdrawn pair', async t => {
  const { a, b, record, ask, flags, directories } = await chatFixture(t);
  const { pair, owner, id } = record.body;
  const [entry, other, peer] = await sites(t, [
    { display: () => null }, { peer: 2 }, { peer: 1 },
  ]);
  const outside = b.host.sign({ ...record.body, pair: other.pair, contact: false });
  const one = authority(pair);
  const two = authority(other.pair, 'http://127.0.0.1:2');
  const [left] = one.sign([record]);
  const [right] = two.sign([outside]);
  entry.display = row => row.body.pair === pair ? left : right;
  entry.index.merge({ record });
  entry.index.merge({ record: outside });
  directories[0].submit(b.host.sign({ action: 'withdraw', pair, owner, id, version: 2 }));
  const network = await joinNetwork(entry.node, { ...permitted, displays: [one.pin, two.pin] });
  const page = await network.lookup(terms);
  assert.equal(page.records.length, 2);
  assert.ok(page.evidence.every(e => e.display?.tip === 1));
  const chat = a.chat();
  for (const hit of page.records) {
    await assert.rejects(chat.ask({ ...ask, record: hit }),
      { code: hit.body.pair === pair ? 'UNAVAILABLE' : 'INVALID_RECORD' });
  }
  assert.ok(flags.every(flag => flag.puts.length === 0));
  assert.equal(other.requests + peer.requests, 0);
});
