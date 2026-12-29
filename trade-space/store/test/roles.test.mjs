import assert from 'node:assert/strict';
import test from 'node:test';
import { generateIdentity, newId } from '../../protocol/client.mjs';
import { admit, apply, audit, fixture, grant, history, invitation, list, receipt, rules, say } from './support.mjs';

const denied = { code: 'DENIED' };
const conflict = { code: 'CONFLICT' };
const expired = { code: 'EXPIRED' };

test('a signed preview reveals no title, a forwarded link and a request confer no membership', async t => {
  const { owner, peer, outsider, reviewer, call } = await fixture(t);
  const title = '  Original \0 café \n 保留  ';
  const { space, seq, expires } = await call(owner, { ...invitation, title, role: 'seller' });
  assert.equal(seq, 1);
  const preview = { op: 'preview', space };
  const shown = await call(outsider, preview);
  assert.deepEqual(shown, { space, creator: owner.address, role: 'seller', expires, rules });
  await assert.rejects(call(reviewer, preview), denied);
  await assert.rejects(call(reviewer, invitation), denied);
  await assert.rejects(call(reviewer, apply(space, owner)), denied);
  await assert.rejects(call(owner, apply(space, owner)), denied);
  await assert.rejects(call(peer, apply(space, outsider)), denied);
  await assert.rejects(call(owner, admit(space, peer)), conflict);
  await call(outsider, apply(space, owner));
  await assert.rejects(call(outsider, apply(space, owner)), conflict);
  await assert.rejects(call(outsider, admit(space, outsider)), denied);
  await assert.rejects(call(owner, say(space, 'too early')), conflict);
  for (const who of [reviewer, peer, outsider]) {
    assert.equal((await call(who, list())).spaces.length, 0);
    await assert.rejects(call(who, history(space)), denied);
  }
  await assert.rejects(call(reviewer, audit(space)), denied);
  const waiting = await call(owner, history(space));
  assert.equal(waiting.title, title);
  assert.equal(waiting.events[0].data.title, title);
  assert.deepEqual(waiting.events.map(e => e.op), ['create', 'request']);
  await call(peer, apply(space, owner));
  await call(owner, admit(space, peer));
  await assert.rejects(call(owner, admit(space, outsider)), conflict);
  await assert.rejects(call(peer, preview), conflict);
  await assert.rejects(call(outsider, history(space)), denied);
  const member = await call(peer, history(space));
  assert.ok(member.peer === peer.address && member.creator === owner.address && member.role === 'seller');
  assert.equal(JSON.stringify(member).includes(outsider.address), false);
  assert.deepEqual(member.events.map(e => e.seq), [1, 3, 4]);
  assert.equal((await call(reviewer, history(space))).events.length, 4);
  assert.equal((await call(outsider, list())).spaces.length, 0);
});

test('bounded applications, private pagination, delegated visibility and audit after closure', async t => {
  const { owner, peer, reviewer, agent, call, reopen } = await fixture(t);
  const { space } = await call(owner, invitation);
  const applicants = await Promise.all(Array.from({ length: 64 }, generateIdentity));
  for (const person of applicants.slice(0, 63)) await call(person, apply(space, owner));
  await call(peer, apply(space, owner));
  await assert.rejects(call(applicants[63], apply(space, owner)), { code: 'LIMIT' });
  await call(owner, admit(space, peer));
  await call(peer, grant(space, agent));
  const first = await call(owner, history(space));
  assert.equal(first.next, 40);
  const rest = await call(owner, history(space, first.next));
  assert.equal(rest.next, null);
  assert.equal(rest.events.length, 27);
  for (const read of [
    await call(peer, history(space)), await call(agent, history(space), { as: peer.address }),
  ]) {
    assert.equal(read.next, null);
    assert.deepEqual(read.events.map(event => event.seq), [1, 65, 66, 67]);
    assert.ok(applicants.every(person => !JSON.stringify(read).includes(person.address)));
  }
  await call(peer, { op: 'close', space });
  reopen();
  await assert.rejects(call(agent, history(space), { as: peer.address }), denied);
  await assert.rejects(call(peer, say(space, 'late')), conflict);
  await assert.rejects(call(owner, { op: 'close', space }), conflict);
  await assert.rejects(call(owner, audit(space)), denied);
  const seen = await call(reviewer, history(space));
  assert.equal(seen.state, 'closed');
  assert.equal(seen.next, 40);
  assert.ok(seen.events[1].actor === applicants[0].address);
  assert.equal((await call(reviewer, history(space, seen.next))).events.length, 28);
  assert.deepEqual((await call(reviewer, audit(space))).entries.map(e => e.op), ['history', 'history']);
  const closed = await call(peer, history(space));
  assert.deepEqual(closed.events.map(e => e.op), ['create', 'request', 'admit', 'grant', 'close']);
});

test('waiting cancellation stays private and the 24-hour boundary blocks both request and admission', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { owner, peer, outsider, reviewer, call, reopen } = await fixture(t);
  const { space, expires } = await call(owner, invitation);
  assert.equal(expires, now + 86_400_000);
  now = expires - 1;
  await call(peer, apply(space, owner));
  now++;
  reopen();
  await assert.rejects(call(owner, admit(space, peer)), expired);
  await assert.rejects(call(peer, { op: 'preview', space }), expired);
  await assert.rejects(call(outsider, apply(space, owner)), expired);
  await call(owner, { op: 'close', space });
  assert.equal((await call(owner, history(space))).state, 'closed');
  await assert.rejects(call(reviewer, audit(space)), denied);
  await assert.rejects(call(reviewer, history(space)), denied);
  assert.equal((await call(reviewer, list())).spaces.length, 0);
});

test('grants cannot cross roles or spaces and stale signatures cannot restore revoked access', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { owner, peer, agent, reviewer, call, run, prepare, joinPair, reopen } = await fixture(t);
  const space = await joinPair();
  const other = await joinPair('seller');
  const as = { as: owner.address };
  for (const reserved of [owner, peer, reviewer]) await assert.rejects(call(owner, grant(space, reserved)), denied);
  await assert.rejects(call(owner, grant(space, agent, now)), expired);
  await assert.rejects(call(owner, grant(space, agent, now + 30 * 86_400_000 + 1)), { code: 'INVALID' });
  await call(owner, grant(space, agent, now + 1000));
  const signedRead = await prepare(agent, history(space), as);
  const signedWrite = await prepare(agent, say(space, 'Original text'), as);
  const result = run(signedWrite);
  const event = run(signedRead).events.at(-1);
  assert.ok(event.actor === agent.address && event.as === owner.address && event.seq === result.seq);
  assert.deepEqual(await call(agent, receipt(space, signedWrite.rid), as), result);
  for (const invalid of [history(other), list(), { op: 'close', space }, grant(space, reviewer),
    { op: 'revoke', space, agent: agent.address }, { op: 'preview', space }, invitation]) {
    await assert.rejects(call(agent, invalid, as), denied);
  }
  await assert.rejects(call(agent, say(space, 'wrong side'), { as: peer.address }), denied);
  await assert.rejects(call(reviewer, history(space), as), denied);
  await assert.rejects(call(peer, { op: 'revoke', space, agent: agent.address }), denied);
  await call(owner, { op: 'revoke', space, agent: agent.address });
  reopen();
  assert.throws(() => run(signedRead), denied);
  assert.throws(() => run(signedWrite), denied);
  await assert.rejects(call(agent, receipt(space, signedWrite.rid), as), denied);
  await assert.rejects(call(owner, receipt(space, signedWrite.rid)), { code: 'NOT_FOUND' });
  await call(owner, grant(space, agent, now + 10));
  now += 10;
  assert.throws(() => run(signedRead), expired);
  await assert.rejects(call(agent, say(space, 'late'), as), expired);
  await call(owner, { op: 'close', space });
  await assert.rejects(call(agent, history(space), as), denied);
  assert.equal((await call(peer, history(space))).events.filter(e => e.op === 'say').length, 1);
});

test('grant limits apply separately to each principal and expire without deleting history', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { owner, peer, call, joinPair, reopen } = await fixture(t);
  const space = await joinPair();
  const agents = await Promise.all(Array.from({ length: 33 }, generateIdentity));
  for (const agent of agents.slice(0, 32)) await call(owner, grant(space, agent, now + 100));
  reopen();
  await assert.rejects(call(owner, grant(space, agents[32])), { code: 'LIMIT' });
  await call(peer, grant(space, agents[32]));
  now += 100;
  await call(owner, grant(space, agents[32]));
  await assert.rejects(call(agents[0], history(space), { as: owner.address }), denied);
  const retained = await call(agents[32], history(space), { as: owner.address });
  assert.equal(retained.events.filter(e => e.op === 'grant').length, 34);
});

test('indexed list, history and audit paginate in order without repeating the boundary', async t => {
  const { owner, peer, reviewer, call, joinPair } = await fixture(t);
  const spaces = [];
  for (let i = 0; i < 41; i++) spaces.push(await joinPair(i % 2 ? 'seller' : 'buyer'));
  const waiting = await call(owner, invitation);
  for (const who of [owner, peer, reviewer]) {
    const first = await call(who, list());
    assert.equal(first.spaces.length, 40);
    assert.ok(first.next === first.spaces.at(-1).space);
    const more = await call(who, list(first.next));
    assert.equal(more.next, null);
    const expected = (who === owner ? [...spaces, waiting.space] : spaces.slice()).sort();
    assert.ok([...first.spaces, ...more.spaces].every((row, index) => row.space === expected[index]));
    assert.equal(first.spaces.length + more.spaces.length, expected.length);
  }
  const space = spaces[0];
  for (let i = 0; i < 42; i++) await call(reviewer, history(space));
  const start = await call(reviewer, audit(space));
  const end = await call(reviewer, audit(space, start.next));
  assert.equal(start.entries.length, 40);
  assert.equal(start.entries[0].op, 'list');
  assert.equal(start.next, start.entries.at(-1).seq);
  assert.ok(end.entries[0].seq > start.next);
  assert.equal(end.next, null);
  assert.equal((await call(peer, history(space))).events.length, 3);
  await assert.rejects(call(reviewer, history(newId())), { code: 'NOT_FOUND' });
});
