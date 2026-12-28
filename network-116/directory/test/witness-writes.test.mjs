// G4: a verified receipt permits a write. Invalid input, an incomplete
// conflict or a refused withdrawal must leave the previous state readable.
// Each case uses a private directory and at most one loopback listener.
// No external retries. Release paused replies and close all handles on exit.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { pairId, toHead } from '../../core/index.mjs';
import { openDirectory } from '../index.mjs';
import { author, diskFixture, open } from './helpers.mjs';

const pair = pairId('https://a.example', 'https://b.example');
const conflict = { code: 'CONFLICT' };
const invalid = { code: 'INVALID_RECORD' };

async function fixture(t, path = ':memory:') {
  const stamp = randomBytes(16).toString('base64url');
  const heads = [];
  const control = { reply: () => 'ok' };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    if (req.method !== 'POST' || req.url !== '/v7/observe' || input.stamp !== stamp ||
        Object.keys(input).sort().join() !== 'head,nonce,stamp') {
      res.writeHead(400).end();
      return;
    }
    heads.push(input.head);
    const mode = await control.reply(heads.length);
    const body = { nonce: input.nonce, stamp };
    if (mode === 'ok') body.ok = true;
    res.writeHead(mode === 'reject' ? 503 : 200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const node = 'http://127.0.0.1:' + server.address().port;
  const db = openDirectory({ path, pair, witness: { node, stamp } });
  t.after(() => db.close());
  assert.ok(Object.isFrozen(db.witness) && isDeepStrictEqual(db.witness, { node, stamp }));
  return { db, heads, control, ...author('sample', pair) };
}

function observed(heads, expected) {
  assert.equal(heads.length, expected.length);
  for (const head of expected) {
    assert.ok(heads.some(value => isDeepStrictEqual(value, head)), 'expected signed head missing');
  }
}

test('unprotected directory keeps synchronous submission and merge', t => {
  const db = open(t, pair);
  const { post } = author('sample', pair);
  assert.equal(db.witness, undefined);
  assert.equal(db.submit(post('first')).status, 'stored');
  assert.equal(db.merge({ record: post('second', 2) }), undefined);
});

test('invalid local versions, foreign groups and bad proofs never reach witness', async t => {
  const { db, post, key, heads, withdraw } = await fixture(t);
  await assert.rejects(db.submit(post('jump', 2)), conflict);
  await assert.rejects(db.submit(withdraw(2)), conflict);
  const forged = structuredClone(post('before'));
  forged.body.text = 'after';
  const foreign = post('other', 1, { pair: pairId('https://a.example', 'https://c.example') });
  for (const record of [foreign, forged]) {
    await assert.rejects(db.submit(record), invalid);
    await assert.rejects(db.merge({ record }), invalid);
  }
  const head = toHead(post('valid'));
  await assert.rejects(db.merge({ conflict: [head, { ...head, version: 4 }] }), invalid);
  await assert.rejects(db.merge({ expired: head }), invalid);
  assert.equal(db.read(key).status, 'missing');
  assert.equal(heads.length, 0);
});

test('both writes snapshot caller input before waiting and expose only committed data', async t => {
  const { db, post, key, heads, control } = await fixture(t);
  let previous = null;
  for (const version of [1, 2]) {
    const original = post('sample', version);
    const item = structuredClone({ record: original });
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    control.reply = () => {
      arrived.resolve();
      return release.promise;
    };
    const writing = version === 1 ? db.submit(item.record) : db.merge(item);
    try {
      item.record.body.text = 'changed';
      item.record = post('replacement', version);
      await Promise.race([arrived.promise, writing.then(() => assert.fail('early commit'))]);
      assert.ok(isDeepStrictEqual(db.read(key).record, previous));
      assert.equal(db.changes({ lane: 'state', after: version - 1, limit: 1 }).items.length, 0);
      assert.ok(isDeepStrictEqual(heads.at(-1), toHead(original)));
    } finally {
      release.resolve('ok');
      await writing;
    }
    assert.ok(isDeepStrictEqual(db.read(key).record, original));
    previous = original;
  }
});

test('local conflict observes both heads before suspension and resolves only at higher version', async t => {
  const { db, post, key, heads, control } = await fixture(t);
  const first = post('first');
  const second = post('other');
  await db.submit(first);
  heads.length = 0;
  control.reply = count => count === 2 ? 'incomplete' : 'ok';
  await assert.rejects(db.submit(second));
  assert.ok(isDeepStrictEqual(db.read(key).record, first));
  observed(heads, [toHead(first), toHead(second)]);
  heads.length = 0;
  control.reply = () => 'ok';
  await assert.rejects(db.submit(second), conflict);
  observed(heads, [toHead(first), toHead(second)]);
  assert.equal(db.read(key).status, 'conflict');
  await assert.rejects(db.submit(first), conflict);
  assert.equal(db.read(key).status, 'conflict');
  assert.equal((await db.submit(post('resolved', 2))).status, 'stored');
});

test('remote conflict requires two confirmations, expired proof persists, withdrawal wins', async t => {
  const { db, post, key, heads, control, withdraw } = await fixture(t);
  const item = { conflict: [toHead(post('one', 4)), toHead(post('two', 4))] };
  control.reply = count => count === 2 ? 'reject' : 'ok';
  await assert.rejects(db.merge(item));
  observed(heads, item.conflict);
  assert.equal(db.read(key).status, 'missing');
  heads.length = 0;
  control.reply = () => 'ok';
  await db.merge(item);
  observed(heads, item.conflict);
  assert.equal(db.read(key).status, 'conflict');
  const expired = toHead(post('expired', 5, { expiresAt: 1 }));
  heads.length = 0;
  await db.merge({ expired });
  observed(heads, [expired]);
  assert.equal(db.read(key).status, 'expired');
  const record = withdraw(3);
  control.reply = () => 'reject';
  await assert.rejects(db.merge({ record }));
  assert.equal(db.read(key).status, 'expired');
  control.reply = () => 'ok';
  heads.length = 0;
  await db.merge({ record });
  observed(heads, [toHead(record)]);
  await db.merge({ record });
  await db.merge({ record: post('late', 8) });
  assert.equal(db.read(key).status, 'withdrawn');
});

test('missing confirmation cannot report withdrawal and the original can be retried', async t => {
  const { db, key, post, withdraw, control } = await fixture(t);
  await db.submit(post('active'));
  const record = withdraw(2);
  control.reply = () => 'incomplete';
  await assert.rejects(db.submit(record));
  assert.equal(db.read(key).status, 'active');
  assert.equal(db.changes({ lane: 'withdraw', after: 0, limit: 1 }).items.length, 0);
  control.reply = () => 'ok';
  assert.equal((await db.submit(record)).status, 'withdrawn');
  assert.equal((await db.submit(record)).status, 'withdrawn');
  await assert.rejects(db.submit(post('late', 3)), conflict);
  assert.equal(db.read(key).status, 'withdrawn');
});

function pauseNext(control) {
  const arrived = Promise.withResolvers();
  const reply = Promise.withResolvers();
  control.reply = () => {
    control.reply = () => 'ok';
    arrived.resolve();
    return reply.promise;
  };
  return { arrived: arrived.promise, release: () => reply.resolve('ok') };
}

test('a delayed edit cannot overwrite a withdrawal committed during observation', async t => {
  const { db, post, key, withdraw, control } = await fixture(t);
  await db.submit(post('original'));
  const pending = pauseNext(control);
  const editing = db.submit(post('replacement', 2));
  try {
    await Promise.race([pending.arrived, editing.then(() => assert.fail('early edit'))]);
    await db.merge({ record: withdraw(1) });
    assert.equal(db.read(key).status, 'withdrawn');
  } finally {
    pending.release();
    await assert.rejects(editing, conflict);
  }
  assert.equal(db.read(key).status, 'withdrawn');
  assert.equal(db.changes({ lane: 'state', after: 0, limit: 1 }).items.length, 0);
});

test('the second conflict head and its evidence cannot be replaced during the first request', async t => {
  const { db, post, key, heads, control } = await fixture(t);
  const conflict = [toHead(post('a')), toHead(post('b'))];
  const input = structuredClone({ conflict });
  const pending = pauseNext(control);
  const writing = db.merge(input);
  try {
    await Promise.race([pending.arrived, writing.then(() => assert.fail('early conflict'))]);
    input.conflict[1].version = 90;
    input.conflict = [toHead(post('replacement', 2)), toHead(post('another', 2))];
  } finally {
    pending.release();
    await writing;
  }
  observed(heads, conflict);
  assert.equal(db.read(key).status, 'conflict');
  const items = db.changes({ lane: 'state', after: 0, limit: 1 }).items;
  assert.ok(isDeepStrictEqual(items, [{ conflict }]));
});

test('witness acceptance alone cannot acknowledge a failed commit or a closed original', async t => {
  const { path } = diskFixture(t);
  const { db, post, key, heads, control } = await fixture(t, path);
  const original = post('initial');
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    await assert.rejects(db.submit(original), { code: 'UNAVAILABLE' });
    assert.equal(heads.length, 1);
    assert.equal(db.read(key).status, 'missing');
  } finally {
    reader.close();
  }
  await db.submit(original);
  const pending = pauseNext(control);
  const editing = db.submit(post('next', 2));
  try {
    await Promise.race([pending.arrived, editing.then(() => assert.fail('early edit'))]);
    db.close();
  } finally {
    pending.release();
    await assert.rejects(editing, { code: 'UNAVAILABLE' });
  }
  const reopened = openDirectory({ path, pair, witness: db.witness, existing: true });
  try {
    assert.ok(isDeepStrictEqual(reopened.read(key).record, original));
  } finally {
    reopened.close();
  }
});

test('an owner at capacity cannot consume witness slots for new posts', async t => {
  const { path, open } = diskFixture(t, pair);
  const person = author('next', pair);
  const before = open();
  for (let i = 0; i < 256; i++) before.submit(person.post('test', 1, { id: String(i) }));
  before.close();
  const { db, heads } = await fixture(t, path);
  await assert.rejects(db.submit(person.post('overflow')), { code: 'CAPACITY' });
  assert.equal(heads.length, 0);
  await db.submit(person.withdraw(2, '0'));
  assert.equal((await db.submit(person.post('now fits'))).status, 'stored');
  assert.equal(heads.length, 2);
});
