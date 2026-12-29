import assert from 'node:assert/strict';
import test from 'node:test';
import { admit, apply, audit, grant, history, invitation, list, say } from './support.mjs';
import { deal, offer, ref, simulated, upload } from './simulation.mjs';

const denied = { code: 'DENIED' };
const missing = { code: 'NOT_FOUND' };
const conflict = { code: 'CONFLICT' };
const fixture = t => simulated(t, { single: true });
const recent = (space, before = 0) => ({ op: 'recent', space, before });
const refer = (space, seqs, files = []) => ({ op: 'refer', space, seqs, files });

test('recent seeks backwards without skipping or repeating the boundary and refer pins the exact version', async t => {
  const site = await fixture(t);
  const { call, buyer, seller } = site;
  const space = await site.room();
  let previous;
  let last = 3;
  const versions = [];
  for (const end of [39, 40, 41, 109]) {
    while (++last < end) await call(buyer, say(space, 'Earlier note.'));
    previous = await call(seller, upload(space, 'Revision ' + end, previous?.file, previous?.version));
    versions.push(ref(previous));
    let cursor = 0;
    const all = [];
    do {
      const page = await call(buyer, recent(space, cursor));
      assert.equal(page.events.length, Math.min(20, (cursor || end + 1) - 1));
      if (!cursor) {
        assert.deepEqual(ref(page.events.at(-1).data), ref(previous));
        assert.equal(page.capacity.eventsLeft, 4096 - end);
      }
      all.unshift(...page.events.map(event => event.seq));
      cursor = page.next;
      if (cursor !== null) assert.equal(cursor, page.events[0].seq);
    } while (cursor !== null);
    assert.deepEqual(all, Array.from({ length: end }, (_, i) => i + 1));
  }
  assert.deepEqual((await call(buyer, recent(space, 1))).events, []);
  const result = await call(buyer, refer(space, [109, 40, 4], versions.toReversed()));
  assert.deepEqual(result.events.map(e => e.seq), [4, 39, 40, 41, 109]);
  assert.ok(result.events.every(e => !Object.hasOwn(e.data, 'content')));
  const other = await site.room();
  await assert.rejects(call(buyer, refer(other, [1], versions)), missing);
  await assert.rejects(call(buyer, refer(space, [1, 110], versions)), missing);
  await assert.rejects(call(buyer, refer(space, [1], [{ ...versions[1], digest: versions[0].digest }])), conflict);
  for (const bad of [refer(space, []), refer(space, [1, 1]), refer(space, [], [versions[1], versions[1]])]) {
    await assert.rejects(call(buyer, bad), { code: 'INVALID' });
  }
});

test('new views use current authority, hide unrelated applications and log operator reads before release', async t => {
  const site = await fixture(t);
  const { buyer, seller, agent, other, reviewer, arbitrator, call, config } = site;
  const { rules } = config;
  const { space } = await call(buyer, { ...invitation, rules });
  const alt = await call(other, { ...apply(space, buyer), rules });
  const request = await call(seller, { ...apply(space, buyer), rules });
  const views = [recent(space), refer(space, [request.seq])];
  for (const action of views) await assert.rejects(call(buyer, action), denied);
  assert.equal((await call(buyer, history(space))).events.length, 3);
  assert.equal((await call(buyer, list())).spaces[0].activity.step, 'invitation');
  await call(buyer, admit(space, seller));
  for (const action of views) {
    await assert.rejects(call(other, action), denied);
    await assert.rejects(call(arbitrator, action), denied);
  }
  const hidden = refer(space, [request.seq, alt.seq]);
  const as = { as: seller.address };
  const expires = Date.now() + 60_000;
  await call(seller, grant(space, agent, expires));
  for (const who of [buyer, seller, agent]) {
    const options = who === agent ? as : undefined;
    const result = await call(who, recent(space), options);
    assert.deepEqual(result.events.map(e => e.seq), [1, 3, 4, 5]);
    assert.equal(JSON.stringify(result).includes(other.address), false);
    await assert.rejects(call(who, hidden, options), missing);
    assert.equal((await call(who, views[1], options)).events.length, 1);
  }
  const clock = t.mock.method(Date, 'now', () => expires);
  try {
    for (const action of views) await assert.rejects(call(agent, action, as), { code: 'EXPIRED' });
  } finally { clock.mock.restore(); }
  await call(seller, { op: 'revoke', space, agent: agent.address });
  for (const action of views) await assert.rejects(call(agent, action, as), denied);
  await call(seller, offer(space));
  const terms = (await call(buyer, deal(space))).offer;
  const basis = { space, agreement: terms.agreement };
  for (const person of [buyer, seller]) await call(person, { op: 'approve', ...basis });
  await call(buyer, { ...basis, op: 'fund', payee: seller.address, currency: 'USD', amount: terms.quote.buyerTotal });
  await call(buyer, { ...basis, op: 'challenge', reason: 'Check the record.', evidence: [], base: 0, delivery: 0 });
  for (const operator of [reviewer, arbitrator]) {
    assert.ok((await call(operator, recent(space))).events.some(e => e.actor === other.address));
    assert.equal((await call(operator, hidden)).events.length, 2);
  }
  const entries = (await call(reviewer, audit(space))).entries;
  assert.deepEqual(entries.map(e => e.op), ['recent', 'refer', 'recent', 'refer']);
  assert.deepEqual(entries.map(e => e.actor), [reviewer, reviewer, arbitrator, arbitrator].map(who => who.address));
  assert.equal(entries[0].position, '0');
  assert.deepEqual(JSON.parse(entries[1].position).seqs, hidden.seqs);
});

test('activity tracks decisions and fulfillment separately from closure in indexed pages of forty', async t => {
  const site = await fixture(t);
  const { call, buyer, seller, config } = site;
  const space = await site.room('seller');
  async function step(expected, who, phase) {
    const latest = (await call(buyer, recent(space))).events.at(-1);
    const row = (await call(seller, list())).spaces[0];
    assert.deepEqual(row.activity, { at: latest.at, phase, step: expected, who });
  }
  await step('negotiation', 'both', 'negotiation');
  await call(seller, offer(space));
  await step('approval', 'both', 'negotiation');
  const terms = (await call(seller, deal(space))).offer;
  const basis = { space, agreement: terms.agreement };
  await call(seller, { op: 'approve', ...basis });
  await step('approval', 'buyer', 'negotiation');
  await call(buyer, { op: 'approve', ...basis });
  await step('funding', 'buyer', 'negotiation');
  await call(buyer, { ...basis, op: 'fund', amount: terms.quote.buyerTotal, payee: seller.address, currency: 'USD' });
  await step('delivery', 'seller', 'funded');
  await call(seller, { ...basis, op: 'pause' });
  await step('paused', 'seller', 'funded');
  const request = await call(seller, { ...basis, op: 'cancel' });
  await step('refund', 'buyer', 'funded');
  await call(seller, { ...basis, op: 'withdraw', request: request.seq });
  await call(seller, { ...basis, op: 'resume' });
  const sent = await call(seller, { ...basis, op: 'deliver', base: 0, files: [], note: 'Final text.' });
  await step('acceptance', 'buyer', 'funded');
  await call(buyer, { ...basis, op: 'accept', delivery: sent.seq });
  await step('release', 'buyer', 'funded');
  await call(buyer, { ...basis, op: 'release', delivery: sent.seq, amount: terms.quote.sellerNet,
    currency: 'USD', payee: seller.address });
  await step('finished', null, 'released');
  assert.equal((await call(buyer, recent(space))).capacity.reserved, false);
  await call(buyer, { op: 'close', space });
  await step('closed', null, 'released');
  assert.equal((await call(buyer, refer(space, [sent.seq]))).events.length, 1);
  for (let i = 0; i < 40; i++) await call(buyer, { ...invitation, rules: config.rules });
  const first = await call(buyer, list());
  const next = await call(buyer, list(first.next));
  assert.deepEqual([first.spaces.length, next.spaces.length, next.next], [40, 1, null]);
  const ids = [...first.spaces, ...next.spaces].map(r => r.space);
  assert.deepEqual(ids, [...new Set(ids)].sort());
});

test('maximum targeted page and recent page stay bounded with escaped text', async t => {
  const site = await fixture(t);
  const { call, buyer } = site;
  const space = await site.room();
  const files = [];
  for (let i = 0; i < 24; i++) files.push(ref(await call(buyer, upload(space, 'Small example.'))));
  const seqs = [];
  for (let i = 0; i < 20; i++) seqs.push((await call(buyer, say(space, '\u0000'.repeat(8192)))).seq);
  const page = await call(buyer, recent(space));
  const pinned = await call(buyer, refer(space, seqs.slice(-12), files));
  const bytes = data => Buffer.byteLength(JSON.stringify(data));
  assert.deepEqual([page.events.length, pinned.events.length], [20, 36]);
  assert.ok(bytes(page) < 1024 ** 2 && bytes(pinned) < 1024 ** 2);
  t.diagnostic(JSON.stringify({ recentBytes: bytes(page), referBytes: bytes(pinned) }));
});
