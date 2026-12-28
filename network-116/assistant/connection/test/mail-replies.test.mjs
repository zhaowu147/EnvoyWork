import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createOwner } from '../../../core/index.mjs';
import {
  createEncryptionKey, hashMail, mailId, signControl, signReceipt,
} from '../../../core/mail.mjs';
import { connect } from '../index.mjs';
import { fixture, json } from './local.mjs';

const lifetime = 2_592_000_000;

async function station(t, ttl = 300_000) {
  const service = createOwner();
  const recipient = createOwner();
  const key = service.owner;
  const box = recipient.owner;
  let response;
  const { info, node, calls } = await fixture(t, (path, res, manifest) => {
    if (path === '/') json(res, { ...manifest, expiresAt: Date.now() + ttl });
    else json(res, response ?? {});
  });
  info.mail = { version: 1, key };
  info.endpoints.mail = node + '/v5/mail';
  info.capabilities.push('mail');
  const channel = await connect(node);
  assert.ok(Object.isFrozen(channel) && channel.mailKey === key);

  function control(action, fields = {}) {
    return signControl({
      action, box, key, at: Date.now(), nonce: mailId(), ...fields,
    }, recipient.privateKey);
  }

  function receipt(input, result, fields = {}, signer = service) {
    return signReceipt({
      key: signer.owner, request: hashMail(input), at: Date.now(), result, ...fields,
    }, signer.privateKey);
  }

  async function exchange(input, reply, valid = false) {
    const expected = structuredClone(input);
    const before = calls.length;
    response = reply;
    if (valid) assert.ok(isDeepStrictEqual(await channel.mail(input), reply));
    else await assert.rejects(channel.mail(input), { code: 'UNAVAILABLE' });
    assert.equal(calls.length - before, 1);
    const call = calls[before];
    assert.ok(call.method === 'POST' && call.path === '/v5/mail');
    assert.ok(isDeepStrictEqual(call.data, expected));
    assert.ok(!call.headers.cookie && !call.headers.authorization);
  }

  // Only the transport envelope is under test. No decryption or letter is needed.
  const packet = {
    box, mid: mailId(), at: Date.now(), enc: createEncryptionKey().x,
    ct: Buffer.alloc(32).toString('base64url'),
  };
  return { channel, calls, info, control, receipt, exchange, packet };
}

test('mail binds service, signature, request, clock and exact storage result', async t => {
  const { receipt, exchange, packet } = await station(t);
  const input = { action: 'put', packet };
  const { box, mid, at } = packet;
  const stored = {
    state: 'stored', box, mid, digest: hashMail(packet), until: at + lifetime, proof: null,
  };
  const good = receipt(input, stored);
  await exchange(input, good, true);
  await exchange(input, { ...good, signature: Buffer.alloc(64).toString('base64url') });
  await exchange(input, receipt(input, stored, {}, createOwner()));
  for (const fields of [
    { request: hashMail(packet) }, { at: at - 180_000 }, { at: at + 90_000 },
  ]) await exchange(input, receipt(input, stored, fields));
  for (const fields of [
    { state: 'reserved' }, { box: createOwner().owner }, { mid: mailId() },
    { digest: hashMail(input) }, { until: stored.until + 1 }, { until: at - 1 },
    { proof: {} }, { extra: true },
  ]) await exchange(input, receipt(input, { ...stored, ...fields }));
});

test('taken requires the recipient’s matching signed ack, including site and digest', async t => {
  const { control, receipt, exchange, packet } = await station(t);
  const { box, mid, at } = packet;
  const reference = { mid, digest: hashMail(packet) };
  const input = { action: 'status', box, ...reference };
  const ack = control('ack', reference);
  const taken = { state: 'taken', box, ...reference, until: at + lifetime, proof: ack };
  await exchange(input, receipt(input, taken), true);
  for (const proof of [
    null, { ...ack, signature: Buffer.alloc(64).toString('base64url') },
    control('discard', reference), control('ack', { ...reference, mid: mailId() }),
    control('ack', { ...reference, at: at - 151_000 }),
    control('ack', { ...reference, key: createOwner().owner }),
    control('ack', { ...reference, digest: hashMail(input) }),
  ]) await exchange(input, receipt(input, { ...taken, proof }));
});

test('pull rejects the entire batch on invalid, expired, repeated or excess packets', async t => {
  const { control, receipt, exchange, packet } = await station(t);
  const input = control('pull');
  const batch = packets => receipt(input, { state: 'items', packets });
  const eight = Array.from({ length: 8 }, () => ({ ...packet, mid: mailId() }));
  await exchange(input, batch(eight), true);
  for (const packets of [
    [...eight, packet], [packet, packet], [packet, { ...packet, at: packet.at - 1 }],
    [packet, { ...eight[0], box: createOwner().owner }],
    [packet, { ...eight[0], at: packet.at - lifetime }],
    [packet, { ...eight[0], at: packet.at + 90_000 }],
    [packet, { ...eight[0], extra: true }], [packet, { ...eight[0], ct: '' }],
  ]) await exchange(input, batch(packets));
});

test('invalid input stays local and a refreshed service key blocks pending mail', async t => {
  const { channel, calls, info, control } = await station(t, 200);
  const pull = control('pull');
  await assert.rejects(channel.mail({ ...pull, extra: true }));
  await assert.rejects(channel.mail(control('pull', { at: Date.now() - 121_000 })));
  await assert.rejects(channel.mail(control('pull', { at: Date.now() + 31_000 })));
  assert.equal(calls.length, 1);
  info.mail.key = createOwner().owner;
  await delay(220);
  await assert.rejects(channel.mail(pull), { code: 'UNAVAILABLE' });
  assert.ok(channel.mailKey === pull.body.key);
  assert.ok(calls.length === 2 && calls.every(call => call.path === '/' && !call.data));
});

test('inconsistent capabilities, noncanonical keys and cross-origin mail endpoints fail before any action', async t => {
  const key = createOwner().owner;
  let change;
  const { node, calls } = await fixture(t, (_path, res, info) => {
    const copy = structuredClone(info);
    copy.mail = { version: 1, key };
    copy.endpoints.mail = info.node + '/v5/mail';
    copy.capabilities.push('mail');
    change(copy);
    json(res, copy);
  });
  for (change of [
    i => { i.mail.version = 2; },
    i => { i.mail.key = 'invalid'; },
    i => { i.mail.token = 'extra'; },
    i => { delete i.mail; },
    i => { i.capabilities.pop(); },
    i => { i.endpoints.mail = 'http://127.0.0.1:1/v5/mail'; },
  ]) await assert.rejects(connect(node), /UNAVAILABLE|UNSUPPORTED_VERSION/);
  assert.ok(calls.every(call => call.path === '/'));
});

test('pending deliveries leave room to query status and confirm an earlier item', async t => {
  const { owner: key, privateKey } = createOwner();
  const recipient = createOwner();
  const box = recipient.owner;
  const pending = [];
  const { node, calls } = await fixture(t, (path, res, info, input) => {
    if (path === '/') return json(res, {
      ...info, mail: { version: 1, key }, capabilities: [...info.capabilities, 'mail'],
      endpoints: { ...info.endpoints, mail: info.node + '/v5/mail' },
    });
    if (input.action === 'put') {
      pending.push(res);
      return;
    }
    const { mid, digest } = input.body ?? input;
    const result = { state: 'missing', box, mid, digest, until: null, proof: null };
    json(res, signReceipt({ key, at: Date.now(), request: hashMail(input), result }, privateKey));
  });
  const channel = await connect(node);
  const put = () => channel.mail({
    action: 'put', packet: {
      box, at: Date.now(), mid: mailId(), enc: createEncryptionKey().x,
      ct: Buffer.alloc(32).toString('base64url'),
    },
  });
  const deliveries = Promise.allSettled(Array.from({ length: 4 }, put));
  await assert.rejects(put(), { code: 'CAPACITY' });
  const reference = { box, mid: mailId(), digest: hashMail({}) };
  await channel.mail({ action: 'status', ...reference });
  await channel.mail(signControl({
    action: 'ack', key, ...reference, nonce: mailId(), at: Date.now(),
  }, recipient.privateKey));
  assert.equal(pending.length, 4);
  assert.equal(calls.length, 7);
  for (const res of pending) res.destroy();
  const results = await deliveries;
  assert.ok(results.every(r => r.status === 'rejected' && r.reason.code === 'UNAVAILABLE'));
  assert.equal(calls.length, 7);
});
