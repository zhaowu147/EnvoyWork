import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, generateIdentity, newId, sign } from '../../protocol/client.mjs';
import { create, list, rpc, rules, site, submit } from './local.mjs';

test('a lost creation reply is recoverable after restart without a space ID', async t => {
  const first = await site(t);
  const signed = await first.packet(first.owner, create);
  const receipt = await submit(first.origin, signed);
  assert.ok(receipt.ok);
  assert.deepEqual(await submit(first.origin, signed, true), receipt);
  const conflict = await first.packet(first.owner, { ...create, role: 'seller' }, { rid: signed.rid });
  assert.deepEqual(await submit(first.origin, conflict, false, 409), { ok: false, error: 'CONFLICT' });
  assert.equal((await first.act(first.owner, list)).spaces.length, 1);
  await Promise.all([first.close(), first.close()]);

  const next = await first.reopen();
  assert.equal(next.provider, first.provider);
  const lookup = { op: 'receipt', target: signed.rid };
  assert.deepEqual(await submit(next.origin, await first.packet(first.owner, lookup), true), receipt);
  const other = await first.packet(first.guest, lookup);
  assert.deepEqual(await submit(next.origin, other, false, 404), { ok: false, error: 'NOT_FOUND' });
});

test('both transports enforce admission and recheck permissions on each signed read', async t => {
  const { act, origin, packet, owner, guest, reviewer } = await site(t);
  const agent = await generateIdentity();
  const { space } = await act(owner, { ...create, role: 'seller' }, true);
  const preview = await act(guest, { op: 'preview', space });
  assert.equal(preview.creator, owner.address);
  const read = { op: 'history', space, after: 0 };
  const delegated = await packet(agent, read, { as: owner.address });
  async function denied(signed, mcp) {
    assert.deepEqual(await submit(origin, signed, mcp, 403), { ok: false, error: 'DENIED' });
  }
  await act(guest, { op: 'request', space, creator: preview.creator, rules });
  await denied(await packet(guest, read), true);
  await denied(await packet(reviewer, read), false);
  await denied(delegated, false);
  await act(owner, { op: 'admit', space, candidate: guest.address }, true);
  await act(owner, { op: 'grant', space, agent: agent.address, until: Date.now() + 60_000 });
  assert.ok((await submit(origin, delegated, true)).ok);
  await denied(await packet(agent, { op: 'close', space }, { as: owner.address }), false);
  const text = 'Review this line.\nPreserve e\u0301 and é.';
  const message = await packet(agent, { op: 'say', text, space }, { as: owner.address });
  const stored = await submit(origin, message);
  assert.ok(stored.ok);
  const lookup = await packet(agent, { op: 'receipt', space, target: message.rid }, { as: owner.address });
  assert.deepEqual(await submit(origin, lookup, true), stored);
  assert.equal((await act(guest, read, true)).events.at(-1).data.text, text);
  await act(owner, { op: 'revoke', space, agent: agent.address }, true);
  await denied(delegated, false);
  await denied(lookup, true);
  await act(guest, { op: 'close', space });
  assert.equal((await act(reviewer, read, true)).state, 'closed');
  await denied(await packet(reviewer, { op: 'say', text, space }), true);
  await denied(await packet(owner, { op: 'audit', space, after: 0 }), false);
});

test('a maximum-size file and its revision cross HTTP and MCP without changing bytes', async t => {
  const { act, open, packet, owner, guest, origin, reviewer } = await site(t);
  const { space } = await open();
  const file = newId();
  const data = Buffer.alloc(1024 * 1024, 0xfb);
  for (const base of [0, 1]) {
    data[0] = base;
    const put = { op: 'put', space, file, name: 'sketch.bin', base, content: data.toString('base64') };
    const written = await act(owner, put, base === 0);
    assert.equal(written.digest, await digest(data));
    assert.equal(written.version, base + 1);
    const got = await act(guest, { op: 'get', file, space, version: base + 1 }, base !== 0);
    assert.equal(got.digest, written.digest);
    assert.ok(Buffer.from(got.content, 'base64').equals(data));
    const stale = await packet(guest, put);
    assert.deepEqual(await submit(origin, stale, base === 0, 409), { ok: false, error: 'CONFLICT' });
  }
  await act(guest, { op: 'close', space });
  const first = await act(reviewer, { op: 'get', file, space, version: 1 }, true);
  data[0] = 0;
  assert.ok(Buffer.from(first.content, 'base64').equals(data));
  const { entries } = await act(reviewer, { op: 'audit', space, after: 0 });
  assert.ok(entries.some(row => row.op === 'get' && row.file === file && row.version === 1));
});

test('double escaping cannot strand maximal messages or change cursors between transports', async t => {
  const { origin, provider, owner, guest, open, act } = await site(t);
  const { space, seq } = await open();
  const text = '\u0000'.repeat(8192);
  for (let i = 0; i < 40; i++) await act(owner, { op: 'say', text, space });
  const seen = [];
  let after = seq;
  do {
    const action = { op: 'history', after, space };
    const packet = await sign(guest, provider, action);
    const response = await rpc(origin, 'tools/call', { name: 'trade', arguments: { packet } }, '\u0000'.repeat(256));
    assert.ok(response.size <= 2 * 1024 * 1024);
    const page = JSON.parse(response.json().result.content[0].text);
    assert.ok(page.ok);
    const { events, next } = page.result;
    assert.ok(events.length > 0 && events.length < 40);
    assert.ok(events.every(event => event.data.text === text));
    assert.deepEqual(await submit(origin, packet), page);
    seen.push(...events.map(event => event.seq));
    assert.ok(seen.length <= 40);
    if (next !== null) assert.equal(next, events.at(-1).seq);
    after = next;
  } while (after !== null);
  assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => seq + i + 1));
});
