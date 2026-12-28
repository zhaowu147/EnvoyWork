import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import {
  createEncryptionKey, hashMail, mailId, openLetter, sealLetter, signControl,
  signLetter, verifyControl, verifyReceipt,
} from '../../../core/mail.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { connect } from '../index.mjs';
import { listen } from './local.mjs';

async function station(t, enabled = true) {
  const directory = openDirectory({ path: ':memory:' });
  const storage = enabled ? openMailbox({ path: ':memory:' }) : undefined;
  const requests = [];
  const mailbox = storage && {
    key: storage.key,
    handle(input, source) {
      requests.push(input);
      return storage.handle(input, source);
    },
  };
  t.after(() => {
    directory.close();
    storage?.close();
  });
  const server = createGateway({ directory, mailbox });
  const node = await listen(t, server);
  const paths = [];
  server.on('request', req => paths.push(req.url));
  const home = await connect(node);
  const skill = await connect(node + '/agent/v1/SKILL.md');
  const mcp = await connect(node + '/mcp');
  return { home, skill, mcp, requests, paths };
}

function inbox(channel) {
  const { owner: box, privateKey } = createOwner();
  const encryption = createEncryptionKey();
  const { node, mailKey: key } = channel;
  const until = Date.now() + 60_000;
  const route = { v: 1, box, x: encryption.x, until, sites: [{ node, key }] };
  function control(action, extra = {}) {
    return signControl({ action, box, key, at: Date.now(), nonce: mailId(), ...extra }, privateKey);
  }
  const reserve = control('reserve', { x: route.x, until });
  return { route, reserve, control, decrypt: packet => openLetter(packet, encryption.privateKey) };
}

async function send(channel, input, state) {
  const receipt = await channel.mail(input);
  const body = verifyReceipt(receipt, channel.mailKey);
  assert.ok(body.request === hashMail(input));
  assert.equal(body.result.state, state);
  return body.result;
}

function post(author, contact) {
  return signPost({
    owner: author.owner, id: 'profile', action: 'publish', version: 1,
    text: '民宿', keywords: [], contact, audience: 'public', expiresAt: null,
  }, author.privateKey);
}

test('three entry points deliver a sealed first question, collect it once and verify the proof by status', async t => {
  const { home, skill, mcp, requests, paths } = await station(t);
  assert.ok(home.mailKey === skill.mailKey && skill.mailKey === mcp.mailKey);
  const recipient = createOwner();
  const sender = createOwner();
  const box = inbox(home);
  const reply = inbox(mcp);
  await send(skill, box.reserve, 'reserved');
  await send(mcp, reply.reserve, 'reserved');
  const signed = post(recipient, box.route);
  await mcp.submit(signed);
  const { owner, id, version } = signed.body;
  const { record } = await home.read({ owner, id });
  assert.ok(same(signed, record));
  const letter = signLetter({
    kind: 'ask', from: sender.owner, to: owner, at: Date.now(), mid: mailId(), thread: mailId(),
    basis: { owner, id, version, signature: record.signature }, scope: mailId(),
    text: mailId(), until: box.route.until, reply: reply.route,
  }, sender.privateKey);
  const packet = sealLetter(letter, record.body.contact);
  const ref = { mid: packet.mid, digest: hashMail(packet) };
  const status = { action: 'status', box: packet.box, ...ref };
  paths.length = 0;
  const stored = await send(home, { action: 'put', packet }, 'stored');
  assert.equal(stored.until, packet.at + 2_592_000_000);
  await send(mcp, status, 'stored');
  const pull = box.control('pull');
  const { packets } = await send(mcp, pull, 'items');
  assert.equal(packets.length, 1);
  assert.ok(same(box.decrypt(packets[0]), letter));
  await assert.rejects(skill.mail(pull), { code: 'CONFLICT' });
  const ack = box.control('ack', ref);
  await send(skill, ack, 'taken');
  const confirmed = await send(home, status, 'taken');
  assert.ok(same(verifyControl(confirmed.proof), ack.body));
  assert.equal((await send(mcp, box.control('pull'), 'items')).packets.length, 0);
  assert.deepEqual(paths, ['/v5/mail', '/mcp', '/mcp', '/v5/mail', '/v5/mail', '/v5/mail', '/mcp']);
  const sent = JSON.stringify(requests);
  for (const secret of [letter.body.text, letter.body.scope, owner, sender.owner, record.signature]) {
    assert.ok(!sent.includes(secret));
  }
});

test('eight maximum-size opaque packets fit both transports and discard is never taken', async t => {
  const { home, mcp, skill } = await station(t);
  const box = inbox(home);
  await send(home, box.reserve, 'reserved');
  const packets = [];
  for (let i = 0; i < 8; i++) {
    const packet = {
      box: box.route.box, mid: mailId(), at: Date.now(), enc: createEncryptionKey().x,
      ct: Buffer.alloc(32 * 1024, i).toString('base64url'),
    };
    packets.push(packet);
    await send(i % 2 ? mcp : home, { action: 'put', packet }, 'stored');
  }
  for (const channel of [skill, mcp]) {
    const result = await send(channel, box.control('pull'), 'items');
    assert.ok(same(result.packets, packets));
  }
  const [item] = packets;
  const ref = { mid: item.mid, digest: hashMail(item) };
  await send(mcp, box.control('discard', ref), 'discarded');
  const result = await send(home, { action: 'status', box: item.box, ...ref }, 'discarded');
  assert.equal(result.proof, null);
  const missing = await send(skill, { action: 'status', box: item.box, ...ref, mid: mailId() }, 'missing');
  assert.equal(missing.until, null);
  assert.equal((await send(home, box.control('pull'), 'items')).packets.length, 7);
});

test('absent capability, foreign route, wrong key and extra private fields never result in transmission', async t => {
  const legacy = await station(t, false);
  const { home, skill, mcp, paths } = await station(t);
  for (const channel of [legacy.home, legacy.skill, legacy.mcp]) {
    assert.ok(!('mail' in channel) && !('mailKey' in channel));
  }
  const owner = createOwner();
  const { route, reserve } = inbox(home);
  const foreign = { ...route, sites: [{ node: legacy.home.node, key: home.mailKey }] };
  const wrong = { ...route, sites: [{ node: home.node, key: createOwner().owner }] };
  paths.length = 0;
  legacy.paths.length = 0;
  await assert.rejects(legacy.home.submit(post(owner, foreign)), { code: 'INVALID_RECORD' });
  await assert.rejects(skill.submit(post(owner, wrong)), { code: 'INVALID_RECORD' });
  await assert.rejects(mcp.submit(post(owner, foreign)), { code: 'INVALID_RECORD' });
  await assert.rejects(mcp.mail({ ...reserve, text: mailId() }));
  await assert.rejects(home.mail({ action: 'put', packet: { text: mailId() } }));
  assert.equal(paths.length + legacy.paths.length, 0);
  assert.equal((await legacy.mcp.submit(post(owner, false))).status, 'stored');
});

test('lost reply after commit is resolved by status following mailbox reopen, without sending a second packet', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ew116-gateway-mail-'));
  const path = join(root, 'inbox.sqlite');
  const directory = openDirectory({ path: ':memory:' });
  let storage = openMailbox({ path });
  t.after(() => {
    storage.close();
    directory.close();
    rmSync(root, { recursive: true, force: true });
  });
  let deliveries = 0;
  const mailbox = {
    get key() { return storage.key; },
    handle(input, source) {
      const receipt = storage.handle(input, source);
      if (input.action !== 'put') return receipt;
      deliveries++;
      throw new Error('lost reply');
    },
  };
  const node = await listen(t, createGateway({ directory, mailbox }));
  const channel = await connect(node + '/mcp');
  const { reserve, route } = inbox(channel);
  await send(channel, reserve, 'reserved');
  const { box } = route;
  const packet = {
    box, mid: mailId(), at: Date.now(), enc: createEncryptionKey().x,
    ct: Buffer.alloc(32).toString('base64url'),
  };
  await assert.rejects(channel.mail({ action: 'put', packet }), { code: 'UNAVAILABLE' });
  storage.close();
  storage = openMailbox({ path });
  const home = await connect(node);
  assert.ok(home.mailKey === channel.mailKey);
  const status = { action: 'status', box, mid: packet.mid, digest: hashMail(packet) };
  await send(home, status, 'stored');
  assert.equal(deliveries, 1);
  storage.close();
  storage = openMailbox({ path: ':memory:' });
  await assert.rejects(home.mail(status), { code: 'UNAVAILABLE' });
});
