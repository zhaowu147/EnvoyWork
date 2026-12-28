import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { createEncryptionKey, mailId, signControl } from '../../../core/mail.mjs';
import { newPeopleRequest } from '../../../core/people.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { connect, connectPairNode } from '../index.mjs';
import { fixture, json, listen } from './local.mjs';

const query = { terms: ['京都', '民泊運営'] };
const empty = { records: [], cursor: null, scope: 'local' };

function author() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'kyoto' };
  function publish(pair, version = 1, text = '在京都经营过民宿') {
    return signPost({
      ...key, action: 'publish', version, text, keywords: ['民泊運営'],
      expiresAt: null, contact: false, audience: 'public', ...(pair ? { pair } : {}),
    }, privateKey);
  }
  function withdraw(pair, version) {
    return signPost({ ...key, action: 'withdraw', pair, version }, privateKey);
  }
  return { key, publish, withdraw };
}

async function site(t, peer, mailbox) {
  // The group is bound to the exact origin before the HTTP server starts.
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const pair = pairId(origin, peer);
  const directory = openDirectory({ path: ':memory:', pair });
  const server = createGateway({ origin, peer, directory, mailbox });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    directory.close();
  });
  await new Promise(resolve => reservation.close(resolve));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { origin, pair };
}

test('pair entries pin only their own mailbox and do not contact the named peer', async t => {
  const peer = await fixture(t, (_path, res) => res.destroy());
  const mailbox = openMailbox({ path: ':memory:' });
  t.after(() => mailbox.close());
  const { origin, pair } = await site(t, peer.node, mailbox);
  const { owner: box, privateKey } = createOwner();
  const key = mailbox.key;
  const until = Date.now() + 60_000;
  const { x } = createEncryptionKey();
  const author = createOwner();
  for (const path of ['/', '/agent/v1/SKILL.md', '/mcp']) {
    const channel = await connectPairNode(origin + path);
    assert.ok(channel.mailKey === key);
    const request = signControl({
      action: 'reserve', box, key, at: Date.now(), nonce: mailId(), x, until,
    }, privateKey);
    assert.equal((await channel.mail(request)).body.result.state, 'reserved');
    const record = signPost({
      owner: author.owner, action: 'publish', id: mailId(), version: 1, pair,
      text: 'sample', keywords: [], expiresAt: null, audience: 'public',
      contact: { v: 1, box, x, until, sites: [{ node: origin, key }] },
    }, author.privateKey);
    assert.equal((await channel.submit(record)).status, 'stored');
  }
  assert.equal(peer.calls.length, 0);
});

function describe(info, peer) {
  return { ...info, peer, pair: pairId(info.node, peer), phase: 3, scope: 'pair' };
}

test('paired people search stays on the selected origin and rechecks a withdrawn candidate on retry', async t => {
  const peer = await fixture(t, (_path, res) => res.destroy());
  const { origin, pair } = await site(t, peer.node);
  const home = await connectPairNode(origin);
  const skill = await connectPairNode(origin + '/agent/v1/SKILL.md');
  const mcp = await connectPairNode(origin + '/mcp');
  assert.equal(home.peopleEpoch, mcp.peopleEpoch);
  assert.equal(home.peopleEpoch, skill.peopleEpoch);
  const local = author();
  const direct = author();
  const byKeyword = local.publish(pair, 1, '在京都经营过民宿，中日双语');
  const byText = direct.publish(pair, 1, '民泊運営，做过入住指南');
  await home.submit(byKeyword);
  await mcp.submit(byText);
  const input = {
    mode: 'people', requestId: newPeopleRequest(home.peopleEpoch),
    must: [['民泊運営']], prefer: [['入住指南']], limit: 1,
  };
  const first = await skill.search(input);
  assert.equal(first.scope, 'local');
  assert.deepEqual(first.records, [byText]);
  assert.ok(first.cursor);
  assert.deepEqual(await mcp.search(input), first);
  await home.submit(direct.withdraw(pair, 2));
  const retry = await mcp.search(input);
  assert.deepEqual(retry.records, [byKeyword]);
  assert.equal(peer.calls.length, 0);
});

test('all pair entries work on one chosen node without making any peer requests', async t => {
  const peer = await fixture(t, (_path, res) => res.destroy());
  const { origin, pair } = await site(t, peer.node);
  const { key, publish, withdraw } = author();
  const home = await connectPairNode(origin);
  const mcp = await connectPairNode(origin + '/mcp');
  const skill = await connectPairNode(origin + '/agent/v1/SKILL.md');
  for (const channel of [home, skill, mcp]) {
    assert.ok(Object.isFrozen(channel));
    assert.equal(channel.node, origin);
    assert.equal(channel.peer, peer.node);
    assert.equal(channel.pair, pair);
    assert.deepEqual(await channel.search(query), empty);
    await assert.rejects(channel.submit(publish()), { code: 'INVALID_RECORD' });
    await assert.rejects(channel.submit(publish(pairId(origin, 'https://other.example'))), { code: 'INVALID_RECORD' });
  }
  const first = publish(pair);
  assert.deepEqual(await mcp.submit(first), { ...key, scope: 'local', status: 'stored', version: 1 });
  assert.deepEqual((await skill.search(query)).records, [first]);
  assert.deepEqual((await home.read(key)).record, first);
  const second = publish(pair, 2, '大阪民宿');
  await skill.submit(second);
  assert.deepEqual(await mcp.search(query), empty);
  assert.deepEqual((await home.read(key)).record, second);
  const final = withdraw(pair, 3);
  await home.submit(final);
  assert.deepEqual(await mcp.read(key), { record: final, scope: 'local', status: 'withdrawn' });
  assert.equal(peer.calls.length, 0);
});

test('no silent fallback between single and paired roots, guides or MCP endpoints', async t => {
  const peer = await fixture(t, (_path, res) => res.destroy());
  const { origin } = await site(t, peer.node);
  const directory = openDirectory({ path: ':memory:' });
  t.after(() => directory.close());
  const single = await listen(t, createGateway({ directory }));
  for (const path of ['/', '/mcp', '/agent/v1/SKILL.md']) {
    await assert.rejects(connect(origin + path), { code: 'UNSUPPORTED_VERSION' });
    await assert.rejects(connectPairNode(single + path), { code: 'UNSUPPORTED_VERSION' });
  }
  assert.equal(peer.calls.length, 0);
});

test('bad peer, wrong group, local scope and swapped signed bodies are rejected', async t => {
  const peer = 'https://peer.example';
  let override;
  let page;
  const { node } = await fixture(t, (path, res, info) => {
    json(res, path === '/' ? { ...describe(info, peer), ...override } : page);
  });
  const other = pairId(node, 'https://other.example');
  for (override of [
    { peer: node }, { peer: peer + '/' }, { peer: 'http://remote.invalid' },
    { pair: other }, { pair: null }, { scope: 'local' },
  ]) await assert.rejects(connectPairNode(node), { code: 'UNAVAILABLE' });
  override = {};
  const channel = await connectPairNode(node);
  const { publish, key } = author();
  for (const record of [publish(), publish(other)]) {
    page = { ...empty, records: [record] };
    await assert.rejects(channel.search(query), { code: 'UNAVAILABLE' });
    page = { scope: 'local', status: 'active', record };
    await assert.rejects(channel.read(key), { code: 'UNAVAILABLE' });
  }
});

test('expiry plus a valid but different group blocks the pending submission before sending', async t => {
  let next = false;
  const { node, calls } = await fixture(t, (_path, res, info) => {
    const result = describe(info, next ? 'https://new.example' : 'https://original.example');
    json(res, { ...result, expiresAt: Date.now() + (next ? 300000 : 100) });
  });
  const channel = await connectPairNode(node);
  const record = author().publish(channel.pair);
  next = true;
  await delay(120);
  await assert.rejects(channel.submit(record), { code: 'UNAVAILABLE' });
  assert.deepEqual(calls.map(call => call.path), ['/', '/']);
  assert.equal(channel.peer, 'https://original.example');
});
