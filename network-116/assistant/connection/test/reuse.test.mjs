import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createOwner } from '../../../core/index.mjs';
import { createEncryptionKey, mailId, signControl } from '../../../core/mail.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { connect } from '../index.mjs';
import { fixture, json, listen, sample } from './local.mjs';

const empty = { scope: 'local', records: [], cursor: null };
const query = { terms: ['synthetic'] };
const unavailable = { code: 'UNAVAILABLE' };

for (const path of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  test('public reads share one connection per channel, never a write or mailbox at ' + path, async t => {
    const directory = openDirectory({ path: ':memory:' });
    const mailbox = openMailbox({ path: ':memory:' });
    t.after(() => {
      directory.close();
      mailbox.close();
    });
    const server = createGateway({ directory, mailbox });
    const streams = [];
    server.on('request', req => streams.push(req.socket));
    const node = await listen(t, server);
    const user = sample();
    const first = await connect(node + path);
    const opening = streams.length;
    assert.equal(opening, path === '/' ? 1 : path === '/mcp' ? 4 : 2);
    assert.equal(new Set(streams).size, 1);
    assert.equal((await first.read(user.key)).status, 'missing');
    await first.search(query);
    await first.submit(user.publish(1));
    assert.equal((await first.read(user.key)).status, 'active');
    const { owner: box, privateKey } = createOwner();
    const reserve = signControl({
      action: 'reserve', key: first.mailKey, box, at: Date.now(), nonce: mailId(),
      x: createEncryptionKey().x, until: Date.now() + 60_000,
    }, privateKey);
    await first.mail(reserve);
    await first.submit(user.withdraw(2));
    assert.equal((await first.read(user.key)).status, 'withdrawn');
    assert.equal(streams.length, opening + 7);
    const [read, search, publish, active, mail, withdraw, last] = streams.slice(opening);
    assert.ok(streams[0] === read && read === search && read === active && read === last);
    assert.equal(new Set([read, publish, mail, withdraw]).size, 4);
    const second = await connect(node + path);
    assert.equal((await second.read(user.key)).status, 'withdrawn');
    assert.ok(streams.at(-1) !== read);
    await first.read(user.key);
    assert.ok(streams.at(-1) === read);
  });
}

test('a reused connection reset fails once and the next explicit action can reconnect', async t => {
  const sockets = [];
  const { node, calls } = await fixture(t, (path, res, info) => {
    sockets.push(res.socket);
    if (path === '/') return json(res, info);
    if (sockets.length === 2) return res.destroy();
    return json(res, empty);
  });
  const channel = await connect(node);
  await assert.rejects(channel.search(query), unavailable);
  assert.equal(calls.length, 2);
  assert.ok(sockets[0] === sockets[1]);
  assert.deepEqual(await channel.search(query), empty);
  assert.equal(calls.length, 3);
  assert.ok(sockets[2] !== sockets[1]);
  assert.ok(calls.every(call => !call.headers.cookie && !call.headers.authorization));
});

test('an immediate peer FIN after a complete reply is processed before another public dispatch', async t => {
  const sockets = [];
  const { node, calls } = await fixture(t, (path, res, info) => {
    const socket = res.socket;
    sockets.push(socket);
    json(res, path === '/' ? info : empty);
    // The peer advertises keep-alive but sends its FIN with the reply.
    socket.end();
  });
  const channel = await connect(node);
  for (let i = 0; i < 4; i++) assert.deepEqual(await channel.search(query), empty);
  assert.equal(calls.length, 5);
  assert.equal(new Set(sockets).size, 5);
});

test('close, a short keep-alive hint, peer shutdown and invalid replies retire idle connections', async t => {
  const sockets = [];
  const { node } = await fixture(t, (path, res, info) => {
    sockets.push(res.socket);
    if (path === '/') return json(res, info);
    if (sockets.length === 2) res.setHeader('Connection', 'close');
    if (sockets.length === 3) res.setHeader('Keep-Alive', 'timeout=1');
    if (sockets.length === 4) return res.end('not json');
    return json(res, empty);
  });
  const channel = await connect(node);
  await channel.search(query);
  await channel.search(query);
  await assert.rejects(channel.search(query), unavailable);
  await channel.search(query);
  const closed = once(sockets.at(-1), 'close');
  sockets.at(-1).end();
  await closed;
  await channel.search(query);
  assert.equal(sockets.length, 6);
  assert.equal(new Set(sockets.slice(1)).size, 5);
});

test('idle connections stay bounded across many same-origin channels and expire on their own',
  { timeout: 7000 }, async t => {
    const live = new Set();
    let opened = 0;
    const { node } = await fixture(t, (path, res, info) => {
      const socket = res.socket;
      if (!live.has(socket)) {
        opened++;
        live.add(socket);
        socket.once('close', () => live.delete(socket));
      }
      json(res, path === '/' ? info : empty);
    });
    let channel;
    for (let i = 0; i < 40; i++) channel = await connect(node);
    assert.equal(opened, 40);
    await delay(100);
    assert.ok(live.size > 0 && live.size <= 32);
    await delay(2600);
    assert.equal(live.size, 0);
    await channel.search(query);
    assert.equal(opened, 41);
  });
