import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { digest, newId } from '../../protocol/client.mjs';
import { audit, fixture, get, grant, history, invitation, list, receipt, say } from './support.mjs';

const denied = { code: 'DENIED' };
const conflict = { code: 'CONFLICT' };
const missing = { code: 'NOT_FOUND' };
const limit = { code: 'LIMIT' };

function upload(space, file, base, bytes) {
  return { op: 'put', space, file, base, name: 'First · Café ' + base + '.bin', content: bytes.toString('base64') };
}

test('creation recovery has no space, other receipts require the original actor, role and space', async t => {
  const { owner, peer, agent, provider, call, prepare, run, reopen, joinPair } = await fixture(t);
  const creation = await prepare(owner, invitation);
  const result = run(creation);
  assert.equal(reopen(), provider);
  const find = { op: 'receipt', target: creation.rid };
  assert.deepEqual(await call(owner, find), result);
  assert.deepEqual(await call(owner, { ...find, space: result.space }), result);
  assert.deepEqual(run(creation), result);
  await assert.rejects(call(peer, find), missing);
  await assert.rejects(call(owner, { ...invitation, title: 'Changed' }, { rid: creation.rid }), conflict);
  assert.equal((await call(owner, list())).spaces.length, 1);
  const space = await joinPair();
  const message = say(space, ' \nOriginal\0 Cafe\u0301. ');
  const first = await prepare(owner, message);
  const saved = run(first);
  assert.deepEqual(run(first), saved);
  assert.deepEqual(await call(owner, message, { rid: first.rid }), saved);
  await assert.rejects(call(owner, { ...message, text: message.text.trim() }, { rid: first.rid }), conflict);
  await assert.rejects(call(owner, { op: 'receipt', target: first.rid }), denied);
  await assert.rejects(call(owner, receipt(result.space, first.rid)), missing);
  await assert.rejects(call(peer, receipt(space, first.rid)), missing);
  await call(peer, grant(space, agent));
  const as = { as: peer.address, rid: first.rid };
  const byAgent = await call(agent, say(space, 'Another writer'), as);
  assert.deepEqual(await call(agent, receipt(space, first.rid), { as: peer.address }), byAgent);
  await assert.rejects(call(agent, receipt(space, first.rid)), missing);
  assert.deepEqual(await call(owner, receipt(space, first.rid)), saved);
  const view = await call(peer, history(space));
  assert.equal(view.events.filter(e => e.op === 'say').length, 2);
  assert.equal(view.events.find(e => e.seq === saved.seq).data.text, message.text);
});

test('compare-and-swap revisions preserve bytes, digests and audit evidence through restart', async t => {
  const { owner, peer, agent, reviewer, outsider, call, prepare, run, joinPair, reopen } = await fixture(t);
  const space = await joinPair('seller');
  const file = newId();
  const one = randomBytes(23);
  const two = randomBytes(1024 * 1024);
  const put = upload(space, file, 0, one);
  const future = upload(space, file, 1, two);
  await assert.rejects(call(owner, future), conflict);
  await assert.rejects(call(reviewer, put), denied);
  const v1 = await call(peer, put);
  assert.equal(v1.digest, await digest(one));
  await assert.rejects(call(owner, put), conflict);
  await call(owner, grant(space, agent));
  const as = { as: owner.address };
  const before = await prepare(agent, get(space, file, 1), as);
  assert.ok(run(before).content === put.content);
  const revision = await prepare(agent, future, as);
  const v2 = run(revision);
  assert.equal(v2.digest, await digest(two));
  assert.equal(v2.version, 2);
  assert.deepEqual(run(revision), v2);
  reopen();
  assert.deepEqual(await call(agent, receipt(space, revision.rid), as), v2);
  await assert.rejects(call(peer, future), conflict);
  await assert.rejects(call(outsider, get(space, file, 2)), denied);
  await call(owner, { op: 'revoke', space, agent: agent.address });
  assert.throws(() => run(before), denied);
  await call(peer, { op: 'close', space });
  reopen();
  const all = await call(reviewer, history(space));
  const versions = all.events.filter(e => e.op === 'put');
  assert.equal(versions.length, 2);
  assert.ok(versions[1].actor === agent.address && versions[1].as === owner.address);
  for (const [i, body] of [one, two].entries()) {
    const action = get(space, file, i + 1);
    const name = i ? future.name : put.name;
    const data = { file, version: i + 1, size: body.length, name, digest: await digest(body) };
    assert.deepEqual(versions[i].data, { ...data, base: i });
    for (const reader of [reviewer, owner, peer]) {
      const { content, ...meta } = await call(reader, action);
      assert.deepEqual(meta, data);
      assert.ok(Buffer.from(content, 'base64').equals(body));
    }
  }
  await assert.rejects(call(reviewer, get(space, file, 3)), missing);
  reopen();
  const { entries } = await call(reviewer, audit(space));
  assert.ok(entries.every(e => e.space === space && e.actor === reviewer.address && e.at > 0));
  assert.deepEqual(entries.map(e => [e.op, e.file, e.version]),
    [['history', null, null], ['get', file, 1], ['get', file, 2]]);
  assert.equal((await call(peer, history(space))).events.length, all.events.length);
});

test('revision insert failure rolls back the entire write, and a damaged BLOB cannot be exported', async t => {
  const { dir, owner, reviewer, call, prepare, run, joinPair, close, reopen } = await fixture(t);
  const space = await joinPair();
  const file = newId();
  const request = await prepare(owner, upload(space, file, 0, randomBytes(73)));
  function offline(action) {
    close();
    const db = new DatabaseSync(join(dir, 'trade.sqlite'));
    try { action(db); } finally { db.close(); }
    reopen();
  }
  // A synthetic SQL failure occurs after state and receipt changes but before commit.
  offline(db => db.exec("CREATE TRIGGER fail BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT, 'test'); END"));
  assert.throws(() => run(request), { code: 'UNAVAILABLE' });
  assert.equal((await call(owner, history(space))).events.length, 3);
  await assert.rejects(call(owner, receipt(space, request.rid)), missing);
  offline(db => db.exec('DROP TRIGGER fail'));
  assert.equal(run(request).seq, 4);
  offline(db => db.exec("CREATE TRIGGER fail BEFORE INSERT ON reviews BEGIN SELECT RAISE(ABORT, 'test'); END"));
  for (const action of [list(), history(space), get(space, file, 1), audit(space)]) {
    await assert.rejects(call(reviewer, action), { code: 'UNAVAILABLE' });
  }
  assert.equal((await call(owner, history(space))).events.length, 4);
  offline(db => db.exec('DROP TRIGGER fail'));
  assert.equal((await call(reviewer, audit(space))).entries.length, 0);
  offline(db => db.prepare('UPDATE revisions SET content=?').run(randomBytes(73)));
  for (const who of [owner, reviewer]) {
    await assert.rejects(call(who, get(space, file, 1)), { code: 'UNAVAILABLE' });
  }
});

test('low disk space blocks new intake, keeps receipts, inspection, export, revocation and closure', async t => {
  const { agent, owner, peer, reviewer, dir, call, prepare, run, joinPair, close, reopen } = await fixture(t);
  const space = await joinPair();
  const file = newId();
  const original = randomBytes(1024);
  const put = await prepare(owner, upload(space, file, 0, original));
  const accepted = run(put);
  await call(owner, grant(space, agent));
  // Exercise the real admission branch without changing the host disk.
  const minimumBlocks = 132n * 1024n * 1024n / 4096n;
  let bavail = minimumBlocks - 1n;
  const mock = t.mock.method(fs, 'statfsSync', () => ({ bavail, bsize: 4096n }));
  syncBuiltinESMExports();
  try {
    reopen();
    await assert.rejects(call(owner, invitation), limit);
    await assert.rejects(call(peer, say(space, 'held')), limit);
    await assert.rejects(call(owner, upload(space, file, 1, randomBytes(64))), limit);
    assert.deepEqual(run(put), accepted);
    assert.deepEqual(await call(owner, receipt(space, put.rid)), accepted);
    const checked = await call(reviewer, get(space, file, 1));
    assert.ok(Buffer.from(checked.content, 'base64').equals(original));
    assert.equal((await call(peer, history(space))).events.length, 5);
    await call(owner, { op: 'revoke', space, agent: agent.address });
    await call(peer, { op: 'close', space });
    assert.equal((await call(reviewer, history(space))).state, 'closed');
    bavail = minimumBlocks;
    assert.equal((await call(owner, invitation)).seq, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await call(owner, invitation)).seq, 1);
  close();
  const raw = readFileSync(join(dir, 'trade.sqlite'));
  // The attachment has a single BLOB copy, with no base64 duplicate in history or receipts.
  assert.equal(raw.includes(original.toString('base64')), false);
});
