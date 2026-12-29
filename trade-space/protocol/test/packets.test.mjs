import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign as rawSign, verify as rawVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { digest, generateIdentity, newId, sign } from '../client.mjs';
import { isAddress, parseJSON, verify } from '../verify.mjs';

const invalid = { code: 'INVALID', message: 'INVALID' };
const expired = { code: 'EXPIRED', message: 'EXPIRED' };
const domain = 'envoywork.trade.3.1.action\n';
const provider = newId();
const space = newId();
const file = newId();
const at = 1_800_000_000_000;
const rules = 'trade-3.1';
const owner = await generateIdentity();
const actor = await generateIdentity();
const publicKey = address => createPublicKey({
  format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: address.slice(7) },
});
const pkcs8 = identity => createPrivateKey({
  type: 'pkcs8', format: 'der', key: Buffer.from(identity.privateKey, 'base64url'),
});
const reverse = object => Object.fromEntries(Object.entries(object).reverse());
const request = (action, options = {}) => sign(actor, provider, action, { at, ...options });

test('portable identities correspond to independent raw public keys and never appear in packets', async () => {
  const local = parseJSON(JSON.stringify(actor));
  assert.deepEqual(Object.keys(local), ['address', 'privateKey']);
  assert.ok(isAddress(local.address) && local.address !== owner.address);
  assert.ok(/^[A-Za-z0-9_-]{64}$/.test(local.privateKey));
  const key = pkcs8(local);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.ok(publicKey(local.address).equals(createPublicKey(key)));
  const packet = await sign(local, provider, { op: 'list', after: '' });
  assert.ok(!JSON.stringify(packet).includes(local.privateKey));
  assert.ok(verify(packet, provider).as === actor.address);
  assert.match(packet.rid, /^[a-f0-9]{32}$/);
  assert.equal(new Set(Array.from({ length: 256 }, newId)).size, 256);
  for (const value of [null, 0, {}, local.address + '=', 'trade1_' + 'A'.repeat(42) + 'B',
    'other_' + local.address.slice(7), local.address.slice(1), local.address + '\n']) {
    assert.equal(isAddress(value), false);
  }
});

test('mistyped, noncanonical or unrelated private keys fail locally without leaking input', async () => {
  const bad = Buffer.from(actor.privateKey, 'base64url');
  bad[0] = 0;
  for (const identity of [
    { ...actor, address: owner.address }, { ...actor, privateKey: owner.privateKey },
    { ...actor, privateKey: actor.privateKey + '=' }, { ...actor, privateKey: 'A'.repeat(63) },
    { ...actor, privateKey: bad.toString('base64url') }, { ...actor, privateKey: '#'.repeat(64) },
    { ...actor, extra: true }, { address: actor.address }, null,
  ]) {
    await assert.rejects(sign(identity, provider, { op: 'list', after: '' }),
      error => error.code === 'INVALID' && error.message === 'INVALID' && !error.cause);
  }
});

const shapes = [
  { op: 'create', title: 'Illustration review', role: 'seller', rules },
  { op: 'create', title: 'Illustration review', role: 'buyer', rules },
  { op: 'preview', space },
  { op: 'request', space, creator: owner.address, rules },
  { op: 'admit', space, candidate: owner.address },
  { op: 'close', space },
  { op: 'say', space, text: '  Line one.\r\n"Line two" \\ / \t e\u0301 \u2028 \u0000  ' },
  { op: 'put', space, file, base: 0, name: 'First draft.png', content: 'AP8=' },
  { op: 'grant', space, agent: owner.address, until: at + 86400000 },
  { op: 'revoke', space, agent: owner.address },
  { op: 'receipt', space, target: newId() },
  { op: 'receipt', target: newId() },
  { op: 'list', after: '' },
  { op: 'list', after: space },
  { op: 'history', space, after: 0 },
  { op: 'get', space, file, version: 1 },
  { op: 'audit', space, after: 1 },
];

test('all actions use the same canonical bytes in raw HTTP and nested MCP JSON', async () => {
  for (const action of shapes) {
    const rid = newId();
    const packet = await request(reverse(action), { rid });
    const unsigned = { v: 1, provider, actor: actor.address, as: actor.address, rid, at, action };
    const bytes = Buffer.from(domain + JSON.stringify(unsigned));
    const signature = rawSign(null, bytes, pkcs8(actor));
    assert.ok(signature.toString('base64url') === packet.signature);
    assert.ok(rawVerify(null, bytes, publicKey(actor.address), signature));
    const reordered = reverse({ ...packet, action: reverse(action) });
    const http = parseJSON(JSON.stringify(reordered, null, 2));
    const mcp = parseJSON(JSON.stringify({ arguments: { packet: reordered } })).arguments.packet;
    for (const input of [http, mcp]) {
      const result = verify(input, provider, at);
      assert.ok(JSON.stringify(result) === JSON.stringify({ ...unsigned, signature: packet.signature }));
      assert.notEqual(result, input);
      assert.notEqual(result.action, input.action);
    }
    const replay = await request(action, { rid });
    assert.ok(replay.signature === packet.signature);
  }
});

test('the offline example has the documented byte count and verifies independently', () => {
  const guide = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const packet = parseJSON(guide.match(/```json\n(.+)\n```/)[1]);
  const { signature, ...body } = packet;
  const bytes = Buffer.from(domain + JSON.stringify(body));
  assert.ok(guide.includes('The signing input is ' + bytes.length + ' bytes.'));
  assert.ok(rawVerify(null, bytes, publicKey(body.actor), Buffer.from(signature, 'base64url')));
  assert.ok(verify(reverse(packet), body.provider, body.at));
  packet.action.text = packet.action.text.replace('\n', ' ');
  assert.throws(() => verify(packet, body.provider, body.at), invalid);
});

test('approval inputs are copied before asynchronous signing and verification returns a snapshot', async () => {
  const original = { ...actor };
  const options = { rid: newId(), at, as: owner.address };
  const rid = options.rid;
  const action = { op: 'say', space, text: 'Please keep this wording.' };
  const pending = sign(original, provider, action, options);
  original.privateKey = owner.privateKey;
  options.as = actor.address;
  options.rid = newId();
  action.text = 'Change';
  const packet = await pending;
  const verified = verify(packet, provider, at);
  assert.ok(verified.actor === actor.address && verified.as === owner.address && verified.rid === rid);
  packet.action.text = 'Changed after verification';
  assert.equal(verified.action.text, 'Please keep this wording.');
  assert.throws(() => verify(packet, provider, at), invalid);
});

test('every field, provider and domain is bound, including the delegated identity and file bytes', async () => {
  const action = shapes.find(v => v.op === 'put');
  const packet = await request(action, { as: owner.address });
  const { signature, ...unsigned } = packet;
  for (const patch of [
    { v: 2 }, { provider: newId() }, { actor: owner.address }, { as: actor.address },
    { rid: newId() }, { at: at + 1 }, { signature: signature + '=' },
    { signature: signature.slice(0, -1) + 'B' }, { unsigned: true },
    { action: { ...action, content: 'AP4=' } }, { action: { ...action, file: newId() } },
    { action: { ...action, space: newId() } }, { action: { ...action, base: 1 } },
    { action: { ...action, name: 'Renamed.png' } }, { action: { op: 'preview', space } },
  ]) {
    const altered = { ...packet, ...patch };
    assert.throws(() => verify(altered, altered.provider, at), invalid);
  }
  assert.throws(() => verify(packet, newId(), at), invalid);
  const json = JSON.stringify(unsigned);
  for (const message of [json, 'other\n' + json, domain + json + '\n', domain + JSON.stringify(reverse(unsigned))]) {
    const other = rawSign(null, Buffer.from(message), pkcs8(actor)).toString('base64url');
    assert.throws(() => verify({ ...packet, signature: other }, provider, at), invalid);
  }
});

test('five-minute freshness applies to reads, writes and both receipt shapes', async () => {
  for (const action of shapes) {
    const packet = await request(action);
    for (const direction of [-1, 1]) {
      assert.ok(verify(packet, provider, at + direction * 300000));
      assert.throws(() => verify(packet, provider, at + direction * 300001), expired);
    }
    for (const now of [NaN, Infinity, -1, '0', 1.5, 2 ** 53]) {
      assert.throws(() => verify(packet, provider, now), invalid);
    }
  }
});

test('digest observes the exact Uint8Array view, never an entire backing buffer by accident', async () => {
  const bytes = new Uint8Array([0, 97, 98, 99, 255]);
  assert.equal(await digest(bytes.subarray(1, 4)), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await digest(bytes), createHash('sha256').update(bytes).digest('hex'));
  await assert.rejects(digest('abc'), invalid);
});
