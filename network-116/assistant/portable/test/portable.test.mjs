import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOwner, pairId, signPost, verifyPost } from '../../../core/index.mjs';
import { signCard } from '../../../core/mesh.mjs';
import { signPortable, verifyPortable } from '../../../core/portable.mjs';
import { openPortableIndex } from '../../../directory/portable.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { connectPortable, createPortablePublisher, createPortableReader, openHost } from '../../index.mjs';
import { fixture, json } from '../../connection/test/local.mjs';

const draft = {
  action: 'publish', text: 'Illustration and design', keywords: ['Maps'], expiresAt: null, id: 'notes',
};
const approved = { approved: true };
const query = { terms: ['maps'] };
const missing = { status: 'missing', record: null };

function author(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'ew116-author-'));
  const path = join(tmp.path, 'host.sqlite');
  const host = openHost({ path, create: true });
  t.after(() => { host.close(); tmp.remove(); });
  return { host, path, publisher: createPortablePublisher({ host }) };
}

async function carrier(t) {
  const bind = createServer();
  bind.listen(0, '127.0.0.1');
  await once(bind, 'listening');
  const port = bind.address().port;
  await new Promise(resolve => bind.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const directory = openDirectory({ path: ':memory:' });
  const index = openPortableIndex({ path: ':memory:' });
  const server = createGateway({ origin, directory, portable: { index, neighbors: [] } });
  const calls = [];
  server.prependListener('request', req => calls.push(req.url));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    index.close();
    directory.close();
  });
  return { origin, directory, index, calls };
}

async function simulated(t, respond) {
  const state = { signer: createOwner(), epoch: randomBytes(16).toString('base64url') };
  const site = await fixture(t, (path, res, { node }, data) => {
    if (path !== '/v11/info') return respond(path, res, data);
    const at = Date.now();
    const card = signCard({
      v: 1, key: state.signer.owner, node, at, until: at + 300_000, epoch: state.epoch,
      neighbors: ['http://127.0.0.1:1'], mailKey: null, peer: null, ...state.fields,
    }, state.signer.privateKey);
    json(res, { network: 'EnvoyWork', version: '116', node, portable: { version: 1, card } });
  });
  return { ...site, state };
}

function sample() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: draft.id };
  const publish = (version, fields) => signPortable({
    ...draft, owner, portable: 1, audience: 'public', contact: false, version, ...fields,
  }, privateKey);
  const withdraw = version => signPortable({ action: 'withdraw', ...key, portable: 1, version }, privateKey);
  return { key, publish, withdraw };
}

test('the same signed post reaches a second carrier and can be changed and withdrawn anywhere', async t => {
  const a = await carrier(t);
  const b = await carrier(t);
  const reader = createPortableReader();
  const first = await reader.connect(a.origin);
  const second = await reader.connect(b.origin);
  const { host, publisher } = author(t);
  const owner = host.ensureOwner();
  const key = { owner, id: draft.id };
  const publish = await publisher.preview(first, draft);
  assert.equal(publish.owner, owner);
  assert.equal(publish.contact, false);
  assert.equal(publish.audience, 'public');
  assert.equal(publish.node, a.origin);
  assert.deepEqual(a.calls, ['/v11/info']);
  const original = await publisher.confirm(publish, approved);
  assert.equal(original.status, 'stored');
  assert.ok(verifyPortable(original.record).version === 1);
  assert.equal((await second.submit(original.record)).status, 'stored');
  assert.equal((await second.submit(original.record)).status, 'stored');
  const beforeSearch = b.calls.length;
  assert.deepEqual((await second.search(query)).records, [original.record]);
  assert.deepEqual(b.calls.slice(beforeSearch), ['/v11/search']);
  const edit = await publisher.preview(second, { ...draft, text: 'New maps', base: original.record });
  const changed = await publisher.confirm(edit, approved);
  assert.ok(changed.status === 'stored' && changed.record.body.version === 2);
  assert.equal((await first.search(query)).records.length, 0);
  assert.equal((await first.read(key)).record, null);
  const independent = await connectPortable(a.origin);
  assert.deepEqual((await independent.read(key)).record, original.record);
  const remove = await publisher.preview(first, { action: 'withdraw', id: key.id, base: changed.record });
  const ended = await publisher.confirm(remove, approved);
  assert.ok(ended.status === 'withdrawn' && ended.record.body.version === 3);
  assert.deepEqual((await publisher.saved(key.id)), ended.record);
  assert.equal((await second.search(query)).records.length, 0);
  assert.deepEqual((await first.read(key)).record, ended.record);
  const reconnected = await reader.connect(b.origin);
  assert.equal((await reconnected.search(query)).records.length, 0);
  await assert.rejects(second.submit(changed.record), { code: 'CONFLICT' });
  await assert.rejects(publisher.preview(second, { ...draft, base: changed.record }), { code: 'CONFLICT' });
  assert.ok([...a.calls, ...b.calls].every(path => /^\/v11\/(info|search|read|submit)$/.test(path)));
  assert.equal(a.directory.read(key).status, 'missing');
});

test('the existing owner can explicitly reissue legacy text with fresh approval and a separate ID', async t => {
  const { host, publisher } = author(t);
  const { directory, origin } = await carrier(t);
  const connection = await connectPortable(origin);
  const old = host.sign({ ...draft, owner: host.ensureOwner(), version: 1, audience: 'public', contact: false });
  const body = verifyPost(old);
  const key = { owner: body.owner, id: body.id };
  assert.equal(directory.submit(old).status, 'stored');
  await assert.rejects(connection.submit(old), { code: 'INVALID_RECORD' });
  await assert.rejects(publisher.preview(connection, { ...draft, base: old }), { code: 'INVALID_RECORD' });
  const fresh = { action: 'publish', id: randomUUID(), text: body.text, keywords: body.keywords,
    expiresAt: body.expiresAt };
  const preview = await publisher.preview(connection, fresh);
  assert.notEqual(preview.id, body.id);
  assert.ok(preview.owner === body.owner && preview.contact === false);
  const { record, status } = await publisher.confirm(preview, approved);
  assert.equal(status, 'stored');
  assert.ok(verifyPortable(record).text === body.text && record.signature !== old.signature);
  assert.deepEqual(directory.read(key).record, old);
  assert.throws(() => verifyPost(record), { code: 'INVALID_RECORD' });
  assert.throws(() => host.sign(record.body), { code: 'INVALID_RECORD' });
  assert.throws(() => host.signPortable(body), { code: 'INVALID_RECORD' });
});

test('a fresh host needs exact, single-use, immutable consent before creating its address', async t => {
  const { publisher, host } = author(t);
  const site = await carrier(t);
  const connection = await connectPortable(site.origin);
  const cancelled = await publisher.preview(connection, draft);
  assert.equal(cancelled.createOwner, true);
  assert.equal((await publisher.confirm(cancelled, { approved: 1 })).status, 'cancelled');
  await assert.rejects(publisher.confirm(cancelled, approved), { code: 'INVALID_INPUT' });
  const source = structuredClone(draft);
  const pending = publisher.preview(connection, source);
  source.keywords[0] = 'changed';
  const view = await pending;
  assert.throws(() => { view.keywords[0] = 'changed'; }, TypeError);
  await assert.rejects(publisher.confirm(structuredClone(view), approved), { code: 'INVALID_INPUT' });
  assert.deepEqual(host.identity(), { state: 'new' });
  assert.deepEqual(site.calls, ['/v11/info']);
  const results = await Promise.allSettled([publisher.confirm(view, approved), publisher.confirm(view, approved)]);
  assert.equal(results[0].value.status, 'stored');
  assert.deepEqual(results[0].value.record.body.keywords, draft.keywords);
  assert.equal(results[1].reason.code, 'INVALID_INPUT');
  assert.equal(site.calls.filter(path => path === '/v11/submit').length, 1);
});

test('a lost receipt retains the exact signature across reopening without automatic replay', async t => {
  const { host, path, publisher } = author(t);
  const attempts = [];
  const site = await simulated(t, (path, res, data) => {
    if (path === '/v11/read') {
      return json(res, attempts.length === 2 ? { status: 'active', record: attempts[1] } : missing);
    }
    attempts.push(data);
    if (attempts.length === 1) return res.destroy();
    const { owner, id, version } = data.body;
    json(res, { status: 'stored', owner, id, version });
  });
  const connection = await connectPortable(site.node);
  const pending = await publisher.confirm(await publisher.preview(connection, draft), approved);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(attempts, [pending.record]);
  host.close();
  const reopened = openHost({ path });
  try {
    const saved = await createPortablePublisher({ host: reopened }).saved(draft.id);
    assert.deepEqual(saved, pending.record);
    const { owner, id } = saved.body;
    assert.deepEqual(await connection.read({ owner, id }), missing);
    assert.equal((await connection.submit(saved)).status, 'stored');
    assert.deepEqual((await connection.read({ owner, id })).record, saved);
    assert.deepEqual(attempts, [saved, saved]);
    const destination = await connectPortable((await carrier(t)).origin);
    assert.equal((await destination.submit(saved)).status, 'stored');
    assert.deepEqual((await destination.search(query)).records, [saved]);
    assert.equal(attempts.length, 2);
  } finally {
    reopened.close();
  }
});

test('a newer version, a same-version fork and a withdrawal defeat stale observations', async t => {
  const { key, publish, withdraw } = sample();
  const reader = createPortableReader();
  const a = await carrier(t);
  const b = await carrier(t);
  const left = await reader.connect(a.origin);
  const right = await reader.connect(b.origin);
  const first = publish(1);
  const fork = publish(1, { text: 'Another set of maps' });
  a.index.submit(first);
  b.index.submit(fork);
  assert.deepEqual((await left.search(query)).records, [first]);
  assert.equal((await right.search(query)).records.length, 0);
  assert.equal((await left.read(key)).status, 'conflict');
  const fixed = publish(2);
  b.index.submit(fixed);
  assert.deepEqual((await right.search(query)).records, [fixed]);
  assert.equal((await left.search(query)).records.length, 0);
  const ended = withdraw(1);
  a.index.merge({ record: ended });
  assert.deepEqual((await left.read(key)).record, ended);
  b.index.submit(publish(3));
  assert.equal((await right.search(query)).records.length, 0);
  const separate = await createPortableReader().connect(b.origin);
  assert.equal((await separate.search(query)).records.length, 1);
});

test('card renewal and explicit reconnect pin identity without following neighbors', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reader = createPortableReader();
  const { node, calls, state } = await simulated(t, (path, res) => json(res, missing));
  const { key } = sample();
  const channel = await reader.connect(node);
  const signer = state.signer;
  state.signer = createOwner();
  now += 300001;
  await assert.rejects(channel.read(key), { code: 'UNAVAILABLE' });
  await assert.rejects(reader.connect(node), { code: 'UNAVAILABLE' });
  state.signer = signer;
  state.fields = { mailKey: createOwner().owner };
  await assert.rejects(reader.connect(node), { code: 'UNAVAILABLE' });
  state.fields = { peer: 'http://127.0.0.1:2' };
  await assert.rejects(reader.connect(node), { code: 'UNAVAILABLE' });
  assert.ok(calls.every(c => c.path === '/v11/info'));
  state.fields = {};
  assert.deepEqual(await channel.read(key), missing);
  for (const entry of [node + '/', node + '/v11/info', node + '?query']) {
    await assert.rejects(reader.connect(entry), { code: 'INVALID_INPUT' });
  }
});

test('a signed expiry stays suppressed after a clock rollback and a new carrier', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { publish, key } = sample();
  const reader = createPortableReader();
  const old = publish(1, { expiresAt: now + 10 });
  const { node } = await simulated(t, (path, res) => json(res, path === '/v11/read'
    ? { status: 'expired', record: null } : { scope: 'local', records: [old], cursor: null }));
  const site = await reader.connect(node);
  assert.equal((await site.search(query)).records.length, 1);
  now += 20;
  assert.equal((await site.read(key)).status, 'expired');
  now -= 20;
  const delayed = await carrier(t);
  delayed.index.submit(old);
  assert.equal((await (await reader.connect(delayed.origin)).search(query)).records.length, 0);
  assert.equal((await (await connectPortable(delayed.origin)).search(query)).records.length, 1);
});

test('reject invalid domains, mismatched reads, forged pages and bad input before forwarding', async t => {
  const { owner, privateKey } = createOwner();
  const body = { ...draft, owner, version: 1, audience: 'public', contact: false };
  const old = signPost(body, privateKey);
  const paired = signPost({ ...body, pair: pairId('http://127.0.0.1:1', 'http://127.0.0.1:2') }, privateKey);
  const { key, publish } = sample();
  const valid = publish(1);
  let reply;
  const { node, calls } = await simulated(t, (path, res) => json(res, reply));
  const connection = await connectPortable(node);
  for (const record of [old, paired, { ...valid, signature: old.signature }]) {
    await assert.rejects(connection.submit(record), { code: 'INVALID_RECORD' });
  }
  await assert.rejects(connection.search({ ...query, owner }), { code: 'INVALID_INPUT' });
  await assert.rejects(connection.read({ ...key, version: 1 }), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 1);
  for (const records of [[old], [paired], [valid, valid], [{ ...valid, signature: old.signature }]]) {
    reply = { scope: 'local', records, cursor: null };
    await assert.rejects(connection.search(query), { code: 'UNAVAILABLE' });
  }
  reply = { scope: 'local', records: [valid], cursor: null };
  await assert.rejects(connection.search({ terms: ['unrelated'] }), { code: 'UNAVAILABLE' });
  reply = { status: 'active', record: valid };
  await assert.rejects(connection.read({ ...key, id: 'wrong' }), { code: 'UNAVAILABLE' });
  reply = { status: 'withdrawn', record: valid };
  await assert.rejects(connection.read(key), { code: 'UNAVAILABLE' });
});

test('an acknowledgement needs an exact signed readback and cannot trigger a second submit', async t => {
  const { host, publisher } = author(t);
  host.ensureOwner();
  const site = await simulated(t, (path, res, data) => {
    if (path === '/v11/read') return json(res, missing);
    const { owner, id, version } = data.body;
    json(res, { status: 'stored', owner, id, version: id === 'wrong' ? version + 1 : version });
  });
  const channel = await connectPortable(site.node);
  for (const id of ['wrong', 'missing']) {
    const result = await publisher.confirm(await publisher.preview(channel, { ...draft, id }), approved);
    assert.equal(result.status, 'pending');
    assert.deepEqual(await publisher.saved(id), result.record);
  }
  assert.equal(site.calls.filter(call => call.path === '/v11/submit').length, 2);
  assert.equal(site.calls.filter(call => call.path === '/v11/read').length, 3);
});

test('wrong owners, stale concurrent previews, expired approvals and failed CAS cannot send', async t => {
  const { host, publisher } = author(t);
  const owner = host.ensureOwner();
  const site = await carrier(t);
  const channel = await connectPortable(site.origin);
  const other = sample().publish(1);
  await assert.rejects(publisher.preview(channel, { ...draft, base: other }), { code: 'INVALID_RECORD' });
  await assert.rejects(publisher.preview(channel, { action: 'withdraw', id: draft.id }), { code: 'INVALID_INPUT' });
  await assert.rejects(publisher.preview(channel, { ...draft, contact: false }), { code: 'INVALID_INPUT' });
  assert.throws(() => host.signPortable({ ...other.body, owner, expiresAt: 1 }), { code: 'INVALID_RECORD' });
  const broken = createPortablePublisher({ host: { ...host, put() {
    throw Object.assign(new Error('CAPACITY'), { code: 'CAPACITY' });
  } } });
  await assert.rejects(broken.confirm(await broken.preview(channel, draft), approved), { code: 'CAPACITY' });
  assert.equal(site.calls.filter(path => path === '/v11/submit').length, 0);
  const first = await publisher.preview(channel, draft);
  const later = await publisher.preview(channel, { ...draft, text: 'Something else' });
  const { record } = await publisher.confirm(first, approved);
  await assert.rejects(publisher.confirm(later, approved), { code: 'CONFLICT' });
  const expires = await publisher.preview(channel, { ...draft, base: record });
  t.mock.method(Date, 'now', () => expires.approveBy);
  await assert.rejects(publisher.confirm(expires, approved), { code: 'AUTH_EXPIRED' });
  assert.equal(site.calls.filter(path => path === '/v11/submit').length, 1);
});
