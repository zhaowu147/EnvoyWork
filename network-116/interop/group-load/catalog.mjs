// The same guarded publishing and W-only veto as interop/display/run.mjs.
// Keep private signing material out of the query fixture.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';

const term = () => randomBytes(12).toString('hex');
const keyOf = ({ pair, owner, id }) => ({ pair, owner, id });
const witness = ({ node, stamp }) => ({ node, stamp });

async function until(check, signal, budget = 12_000) {
  const end = performance.now() + budget;
  do {
    signal.throwIfAborted();
    if (await check()) return;
    await delay(200, null, { signal });
  } while (performance.now() < end);
  throw new Error('SETTLE');
}

function sample(core, pair, text) {
  const { owner, privateKey } = core.createOwner();
  const key = { pair, owner, id: 'entry' };
  const sign = input => core.signPost({ ...key, ...input }, privateKey);
  const post = sign({
    action: 'publish', version: 1, audience: 'public', text, keywords: [],
    expiresAt: null, contact: false,
  });
  return {
    post,
    edit: () => sign({ ...post.body, version: 2, text: text + ' ' + term() }),
    stop: () => sign({ action: 'withdraw', version: 2 }),
  };
}

async function present(channel, record) {
  const { owner, id, action } = record.body;
  const status = action === 'withdraw' ? 'withdrawn' : 'active';
  return same(await channel.read({ owner, id }), { scope: 'local', status, record });
}

async function write(channel, record) {
  const { owner, id, version, action } = record.body;
  const status = action === 'withdraw' ? 'withdrawn' : 'stored';
  assert.ok(same(await channel.submit(record), { scope: 'local', status, owner, id, version }));
}

export async function seed(sites, { api, core, transport }, signal) {
  const groups = await Promise.all(sites.groups.map(async ({ a, b, pin }) => {
    const left = await api.connectMeshNode(a);
    const right = await api.connectMeshNode(b);
    assert.ok(left.pair === pin.pair && right.pair === pin.pair && !left.readBatch && !right.readBatch);
    return { left, right, pin: witness(pin), pair: pin.pair };
  }));

  async function replicated(group, record) {
    const { left, right, pin } = group;
    const head = record.body.action === 'publish' ? core.toHead(record) : null;
    await until(async () => same(await transport.readWitness(pin, keyOf(record.body)), head)
      && await present(right, record), signal);
    assert.ok(await present(left, record));
  }

  const blocks = [];
  let edit;
  for (let i = 0; i <= 16; i++) {
    const terms = Array.from({ length: i ? 8 : 1 }, term);
    const expected = [];
    for (let j = 0; j < 5; j++) {
      signal.throwIfAborted();
      const group = groups[j < 2 ? 0 : 1];
      const row = sample(core, group.pair, terms.join(' '));
      await write(group.left, row.post);
      if (i === 0 && j === 2) edit = row.edit();
      expected.push(row.post);
    }
    blocks.push({ terms, expected });
  }
  // Pace readiness checks by replication progress, never resubmit a write.
  for (const { expected } of blocks) {
    for (const [i, record] of expected.entries()) await replicated(groups[i < 2 ? 0 : 1], record);
  }

  const [affected, healthy] = groups;
  const removed = sample(core, healthy.pair, term());
  await write(healthy.left, removed.post);
  await replicated(healthy, removed.post);

  const veto = sample(core, affected.pair, term());
  await write(affected.left, veto.post);
  await replicated(affected, veto.post);
  async function staleCopies() {
    assert.ok(await present(affected.left, veto.post) && await present(affected.right, veto.post));
  }
  // First see the old positive proofs at the same live index. Then change
  // one hot result, withdraw another, and notify only W about the veto.
  async function advance() {
    await write(healthy.left, edit);
    await replicated(healthy, edit);
    blocks[0].expected[2] = edit;
    const withdrawn = removed.stop();
    await write(healthy.left, withdrawn);
    await replicated(healthy, withdrawn);
    assert.equal(await transport.observeWitness(affected.pin, core.toHead(veto.stop())), true);
    assert.ok(await transport.readWitness(affected.pin, keyOf(veto.post.body)) === null);
    await staleCopies();
  }
  return { blocks, blocked: veto.post, removed: removed.post, advance, staleCopies };
}

export async function readers(sites, api) {
  const alternatives = sites.groups.flatMap(({ a, b }) => [a, b]);
  const allowed = new Set([sites.index, ...alternatives]);
  const clients = [];
  // One additional client for veto checks. No measurement inherits a
  // publisher channel, handle, key, or an already observed search result.
  for (let i = 0; i < 9; i++) {
    const client = await api.joinNetwork(sites.index, {
      allowNode: node => allowed.has(node), alternatives,
      routing: { search: [{ node: sites.index, weight: 1 }] },
      displays: sites.groups.map(group => group.pin),
    });
    assert.ok(client.node === sites.index);
    clients.push(client);
  }
  const control = clients.pop();
  return { clients, control };
}

export async function probes(sites, kit, catalog, signal) {
  const { api, verifyProof } = kit;
  const { blocks, blocked, removed } = catalog;
  const index = await api.connectMeshNode(sites.index);
  assert.equal(index.display, 1);
  const pins = sites.groups.map(group => group.pin);
  let searches = 0;
  function search(term) {
    searches++;
    return index.meshSearch({ terms: [term], limit: 5, display: 1 });
  }

  async function matches({ terms, expected }, offline) {
    const page = await search(terms[0]);
    if (page.records.length !== expected.length || page.cursor !== null) return false;
    const left = new Set(expected);
    for (const [i, record] of page.records.entries()) {
      const found = [...left].find(row => same(row, record));
      if (!left.delete(found)) return false;
      const proof = page.proofs[i];
      const pin = pins.find(p => p.pair === record.body.pair);
      if (offline && pin === pins[0]) {
        if (proof !== null) return false;
      } else {
        if (!proof) return false;
        verifyProof(pin, record, proof);
      }
    }
    return true;
  }

  async function vetoed() {
    const reply = await search(blocked.body.text);
    return same(reply.records, [blocked]) && same(reply.proofs, [false]);
  }
  const one = record => matches({ terms: [record.body.text], expected: [record] }, false);
  await until(async () => await matches(blocks[0], false)
    && await matches(blocks.at(-1), false) && await one(removed) && await one(blocked), signal, 20_000);
  await catalog.advance();
  await until(async () => await matches(blocks[0], false)
    && await vetoed() && !(await search(removed.body.text)).records.length, signal, 20_000);
  for (const block of blocks) assert.ok(await matches(block, false));
  return {
    vetoed,
    count: () => searches,
    waitSwitch: offline => until(() => matches(blocks[0], offline), signal, offline ? 18_000 : 38_000),
  };
}
