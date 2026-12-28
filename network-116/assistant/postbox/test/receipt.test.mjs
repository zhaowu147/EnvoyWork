import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOwner } from '../../../core/index.mjs';
import {
  createEncryptionKey, hashMail, mailId, signControl, signReceipt,
} from '../../../core/mail.mjs';
import { fixture } from './helpers.mjs';

// This test endpoint signs structurally valid but untrustworthy answers.
// Only a matching request, result and (when needed) box proof may count.
function fixtureWithSigner(t) {
  const { user, until } = fixture(t);
  const site = createOwner();
  const other = createOwner();
  const box = createOwner();
  const key = site.owner;
  const node = 'https://receipt.test';
  const options = { edit: () => {} };
  let calls = 0;
  const channel = {
    node, mailKey: key,
    async mail(input) {
      calls++;
      const { action } = input.body ?? input;
      const result = action === 'reserve'
        ? { state: 'reserved', box: input.body.box, x: input.body.x, until: input.body.until }
        : action === 'pull' ? { state: 'items', packets: [] }
          : { state: 'stored', box: packet.box, mid: packet.mid, digest: hashMail(packet),
              until: packet.at + 2_592_000_000, proof: null };
      const body = { key, request: hashMail(input), at: Date.now(), result };
      options.edit(body, input);
      const signer = options.wrongKey ? other : site;
      return signReceipt({ ...body, key: signer.owner }, signer.privateKey);
    },
  };
  const route = {
    v: 1, box: box.owner, x: createEncryptionKey().x, sites: [{ key, node }], until,
  };
  const packet = {
    box: box.owner, mid: mailId(), at: Date.now(), enc: route.x, ct: hashMail({}),
  };
  function proof(change = {}) {
    return signControl({
      action: 'ack', at: Date.now(), nonce: mailId(), box: box.owner,
      key, mid: packet.mid, digest: hashMail(packet), ...change,
    }, box.privateKey);
  }
  const { office } = user('caller', [channel]);
  return { office, packet, route, options, proof, other, calls: () => calls };
}

test('service signature does not excuse wrong context, stale time, duration or an invalid box proof', async t => {
  const { office, packet, route, options, proof, other } = fixtureWithSigner(t);
  const query = () => office.status(packet, route);
  const unknown = { status: 'unknown', copies: 0 };
  assert.deepEqual(await query(), { status: 'stored', copies: 1 });
  options.wrongKey = true;
  assert.deepEqual(await query(), unknown);
  options.wrongKey = false;
  for (const mutate of [
    b => b.request = hashMail({}),
    b => b.at -= 120_001,
    b => b.at += 31_000,
    b => b.result.box = other.owner,
    b => b.result.mid = mailId(),
    b => b.result.digest = hashMail({}),
    b => b.result.until++,
    b => b.result.extra = true,
    b => b.result.proof = proof(),
    b => b.result.state = 'taken',
  ]) {
    options.edit = mutate;
    assert.deepEqual(await query(), unknown);
  }
  for (const change of [
    { action: 'discard' }, { key: other.owner }, { mid: mailId() }, { digest: hashMail({}) },
    { at: packet.at - 180_000 }, { at: packet.at + 120_000 },
  ]) {
    options.edit = b => Object.assign(b.result, { state: 'taken', proof: proof(change) });
    assert.deepEqual(await query(), unknown);
  }
  options.edit = b => Object.assign(b.result, { state: 'taken', proof: proof() });
  assert.deepEqual(await query(), { status: 'taken', copies: 1 });
});

test('reservation or pull mismatch cannot create a local route or claim an empty inbox', async t => {
  const { office, packet, route, options } = fixtureWithSigner(t);
  for (const mutate of [
    b => b.result.until++, b => b.result.box = packet.box, b => b.request = hashMail({}),
    b => b.result.x = route.x, b => b.result.state = 'stored',
  ]) {
    options.edit = mutate;
    await assert.rejects(office.reserve(route.until), { code: 'UNAVAILABLE' });
    assert.equal(office.route(), null);
  }
  options.edit = () => {};
  const mine = await office.reserve(route.until);
  const invalid = { packets: [], available: 0, total: 1 };
  const local = { ...packet, box: mine.box };
  for (const packets of [[packet], [local, local], Array(9).fill(local),
    [{ ...local, at: Date.now() - 2_592_000_000 }]]) {
    options.edit = b => { b.result.packets = packets; };
    assert.deepEqual(await office.pull(), invalid);
  }
});

test('a stalled adapter is bounded and a simultaneous ninth operation cannot enter its queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { user, until } = fixture(t);
  let calls = 0;
  const channel = {
    node: 'https://timeout.test', mailKey: createOwner().owner,
    mail() { calls++; return new Promise(() => {}); },
  };
  const { office } = user('timeouts', [channel]);
  const stalled = Array.from({ length: 8 }, () =>
    assert.rejects(office.reserve(until), { code: 'UNAVAILABLE' }));
  await assert.rejects(office.reserve(until), { code: 'CAPACITY' });
  t.mock.timers.tick(5001);
  await Promise.all(stalled);
  await assert.rejects(office.reserve(until), { code: 'UNAVAILABLE' });
  assert.equal(calls, 8);
});
