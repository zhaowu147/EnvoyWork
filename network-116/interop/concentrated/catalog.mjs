// Guarded writes go through the staged gateway. No fixture writes to a DB.
// Unlike G8, the five primary records share one pair. Distinct preference
// scores give every subset an independently checkable order.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';

const word = () => randomBytes(12).toString('hex');
const keyOf = ({ owner, id, pair }) => ({ owner, id, pair });
const readKey = ({ owner, id }) => ({ owner, id });
const pinOf = ({ node, stamp }) => ({ node, stamp });

async function until(test, signal, budget = 12_000) {
  const end = performance.now() + budget;
  do {
    signal.throwIfAborted();
    if (await test()) return;
    await delay(150, null, { signal });
  } while (performance.now() < end);
  throw new Error('NOT_SETTLED');
}

function sample(core, pair, text) {
  const { owner, privateKey } = core.createOwner();
  const key = { pair, owner, id: 'entry' };
  function sign(fields) {
    return core.signPost({ ...key, ...fields }, privateKey);
  }
  const post = sign({
    version: 1, action: 'publish', text, keywords: [],
    audience: 'public', contact: false, expiresAt: null,
  });
  return {
    post,
    edit: () => sign({ ...post.body, text: text + ' ' + word(), version: 2 }),
    stop: version => sign({ version, action: 'withdraw' }),
  };
}

async function write(group, record) {
  const { action, owner, id, version } = record.body;
  const status = action === 'publish' ? 'stored' : 'withdrawn';
  assert.ok(same(await group.left.submit(record), { scope: 'local', owner, id, version, status }));
}

async function both(group, record) {
  const status = record.body.action === 'publish' ? 'active' : 'withdrawn';
  for (const site of [group.left, group.right]) {
    const value = await site.read(readKey(record.body));
    if (!same(value, { scope: 'local', status, record })) return false;
  }
  return true;
}

export async function catalog(sites, { api, core, transport, verifyProof }, controls, signal) {
  const groups = await Promise.all(sites.groups.map(async ({ a, b, pin }) => {
    const left = await api.connectMeshNode(a);
    const right = await api.connectMeshNode(b);
    assert.ok(left.pair === pin.pair && right.pair === pin.pair && !left.readBatch && !right.readBatch);
    return { left, right, pin, pair: pin.pair };
  }));
  const [a, b] = groups;
  const head = (group, record) => transport.readWitness(pinOf(group.pin), keyOf(record.body));
  const prefer = Array.from({ length: 4 }, () => [word()]);
  const unique = word();
  let veto;

  async function publish(group, text) {
    signal.throwIfAborted();
    const row = sample(core, group.pair, text);
    await write(group, row.post);
    controls.published++;
    // Stay inside normal publication and witness-observation budgets.
    await delay(32, null, { signal });
    return row;
  }
  async function replicated(group, record) {
    await until(async () => same(await head(group, record), core.toHead(record))
      && await both(group, record), signal);
  }
  async function block(count, mixed = false) {
    const terms = Array.from({ length: count }, word);
    const expected = [];
    for (let i = 0; i < 5; i++) {
      const words = [...terms, ...prefer.slice(0, 4 - i).flat()];
      if (mixed && !i) words.push(unique);
      const group = mixed && i >= 2 ? b : a;
      const row = await publish(group, words.join(' '));
      if (mixed && !i) veto = row.stop(2);
      expected.push(row.post);
    }
    for (const row of expected) await replicated(row.body.pair === a.pair ? a : b, row);
    return { terms, expected, mixed };
  }

  const blocks = [await block(1)];
  for (let i = 0; i < 16; i++) blocks.push(await block(8));
  const mixed = await block(1, true);
  const marker = word();
  const author = await publish(a, marker);
  const edit = author.edit();
  const withdrawal = author.stop(3);
  await replicated(a, author.post);
  // Keep the two stale originals. Only W and its subscriber see the veto.
  assert.equal(await transport.observeWitness(pinOf(a.pin), core.toHead(veto)), true);
  assert.ok(await head(a, veto) === null && await both(a, mixed.expected[0]));

  await sites.startIndex();
  const index = await api.connectMeshNode(sites.index);
  assert.equal(index.display, 1);
  function probe(term) {
    controls.probes++;
    return index.meshSearch({ terms: [term], display: 1, limit: 5 });
  }

  async function ready(block, offline = false) {
    const page = await probe(block.terms[0]);
    if (page.records.length !== 5 || page.cursor !== null) return false;
    const seen = new Set();
    for (const [i, record] of page.records.entries()) {
      const n = block.expected.findIndex(item => same(record, item));
      if (n < 0 || seen.has(n)) return false;
      seen.add(n);
      const proof = page.proofs[i];
      const group = record.body.pair === a.pair ? a : b;
      if (block.mixed && n === 0) {
        if (proof !== false) return false;
      } else if (offline && group === a) {
        if (proof !== null) return false;
      } else {
        if (!proof) return false;
        verifyProof(group.pin, record, proof);
      }
    }
    return true;
  }

  async function markerReady() {
    const page = await probe(marker);
    if (!same(page.records, [author.post]) || !page.proofs[0]) return false;
    verifyProof(a.pin, author.post, page.proofs[0]);
    return true;
  }
  async function blocked() {
    const page = await probe(unique);
    return same(page.records, [mixed.expected[0]]) && same(page.proofs, [false]);
  }
  await until(async () => await ready(blocks[0]) && await ready(mixed)
    && await markerReady() && await blocked(), signal, 20_000);
  for (const page of blocks) assert.ok(await ready(page));
  controls.setupProbes = controls.probes;

  // Only the two v1 submissions below change this record. Index and W
  // observations are separate from both submissions and all timed lookups.
  async function change() {
    const stats = controls.change = {};
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    await write(a, edit);
    stats.editAckMs = elapsed();
    await until(async () => same((await probe(marker)).records, [edit]), signal, 5000);
    stats.editIndexedMs = elapsed();
    const updated = await head(a, edit);
    assert.ok(updated === null || same(updated, core.toHead(edit)));
    stats.editConfirmedWhenChecked = updated !== null;
    await write(a, withdrawal);
    stats.withdrawAckMs = elapsed();
    await until(async () => !(await probe(marker)).records.length, signal, 5000);
    stats.removedMs = elapsed();
    assert.ok(await head(a, withdrawal) === null);
    stats.witnessStopped = true;
  }

  async function finish() {
    assert.ok(await blocked() && await ready(mixed) && await ready(blocks[0]));
    assert.ok(!(await probe(marker)).records.length && await both(a, withdrawal));
    assert.ok(await both(a, mixed.expected[0]) && await head(a, veto) === null);
    controls.signedWithdrawalBoth = true;
    controls.staleCopiesBoth = true;
  }
  const wait = offline => until(async () => await ready(blocks[0], offline)
    && await ready(mixed, offline), signal, offline ? 18_000 : 38_000);
  return { blocks, mixed, prefer, unique, blocked, change, finish, wait };
}
