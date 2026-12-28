import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openHost } from '../../host/index.mjs';
import { createPublisher } from '../index.mjs';
import { draft, edit, error, fixture, service } from './support.mjs';

function offline() {
  throw error();
}

for (const accepted of [false, true]) {
  test('a reopened host can recover from loss ' + (accepted ? 'after acceptance' : 'before acceptance'),
    async t => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-publisher-')));
      const path = join(root, 'private.sqlite');
      const { channel, faults, submitted, reads } = service();
      let host;
      t.after(async () => {
        await host?.close();
        rmSync(root, { recursive: true, force: true });
      });
      host = await openHost({ path, create: true });
      const first = createPublisher({ channel, host, confirm: () => true });
      faults[accepted ? 'after' : 'before'] = offline;
      faults.read = offline;
      const pending = await first.publish(draft);
      assert.equal(pending.status, 'pending');
      assert.equal(pending.acknowledged, false);
      await host.close();

      host = await openHost({ path, create: false });
      const reopened = createPublisher({ host, channel });
      const { id, owner } = pending;
      assert.equal((await reopened.list())[0].id, id);
      assert.equal((await host.identity()).owner, owner);
      const other = createPublisher({ host, channel: service('https://other.test').channel });
      assert.deepEqual(await other.list(), []);
      await assert.rejects(other.resume(id, { retry: true }), { code: 'NOT_FOUND' });
      assert.equal((await reopened.resume(id, { retry: true })).status, 'pending');
      assert.equal(submitted.length, 1);
      delete faults.before;
      delete faults.after;
      delete faults.read;
      const observed = await reopened.resume(id);
      assert.equal(observed.status, accepted ? 'published' : 'pending');
      assert.equal(submitted.length, 1);
      const verified = await reopened.resume(id, { retry: true });
      assert.equal(verified.status, 'published');
      assert.equal(verified.owner, owner);
      assert.equal(submitted.length, accepted ? 1 : 2);
      if (!accepted) assert.equal(JSON.stringify(submitted[0]), JSON.stringify(submitted[1]));
      assert.ok(reads.every(key => key.id === id && key.owner === owner));
    });
}

test('a durable staged record survives interruption immediately after the first CAS, before any submit', async () => {
  const { publisher, host, submitted, log } = fixture();
  const interrupted = {
    ...host,
    put(...args) {
      host.put(...args);
      throw error();
    },
  };
  await assert.rejects(publisher(() => true, interrupted).publish(draft), { code: 'UNAVAILABLE' });
  assert.equal(submitted.length, 0);
  const resumed = publisher();
  const [entry] = await resumed.list();
  assert.equal(entry.status, 'pending');
  assert.equal((await resumed.resume(entry.id)).status, 'pending');
  assert.equal(submitted.length, 0);
  assert.equal((await resumed.resume(entry.id, { retry: true })).status, 'published');
  assert.equal(submitted.length, 1);
  assert.equal(log.filter(name => name === 'sign').length, 1);
});

test('a mismatched acknowledgement and a modified or wrongly scoped read cannot prove visibility', async () => {
  const { publisher, submitted, posts, faults } = fixture();
  faults.after = record => ({ ...record.body, scope: 'local', status: 'stored', version: 99 });
  faults.read = ({ id }) => {
    const record = structuredClone(posts.get(id));
    record.body.text += '!';
    return { scope: 'local', status: 'active', record };
  };
  const pending = await publisher().publish(draft);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.acknowledged, false);
  faults.read = ({ id }) => ({ scope: 'global', status: 'active', record: posts.get(id) });
  assert.equal((await publisher().resume(pending.id, { retry: true })).status, 'pending');
  delete faults.read;
  assert.equal((await publisher().resume(pending.id)).status, 'published');
  assert.equal(submitted.length, 1);
});

test('a matching receipt or earlier verified result blocks retransmission after a stale missing read', async () => {
  const { publisher, submitted, faults } = fixture();
  const missing = () => ({ scope: 'local', status: 'missing', record: null });
  faults.read = missing;
  const pending = await publisher().publish(draft);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.acknowledged, true);
  assert.equal((await publisher().resume(pending.id, { retry: true })).status, 'pending');
  delete faults.read;
  assert.equal((await publisher().resume(pending.id)).status, 'published');
  faults.read = missing;
  assert.equal((await publisher().resume(pending.id, { retry: true })).status, 'pending');
  assert.equal(submitted.length, 1);
});

test('a retry is a single durable reservation and must be explicitly requested', async () => {
  const { publisher, submitted, faults, log } = fixture();
  faults.before = offline;
  const { id } = await publisher().publish(draft);
  for (const retry of ['true', {}, 1, null]) {
    await assert.rejects(publisher().resume(id, { retry }), { code: 'INVALID_INPUT' });
  }
  assert.equal((await publisher().resume(id, {})).status, 'pending');
  assert.equal(submitted.length, 1);
  assert.equal((await publisher().resume(id, { retry: true })).status, 'pending');
  delete faults.before;
  assert.equal((await publisher().resume(id, { retry: true })).reason, 'RETRY_USED');
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[0], submitted[1]);
  assert.equal(log.filter(name => name === 'sign').length, 1);
});

test('no signature after preview expiry, no visible success for an expired read', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { publisher, log, submitted, faults } = fixture();
  await assert.rejects(publisher(() => {
    t.mock.timers.tick(1000);
    return true;
  }).publish({ ...draft, expiresAt: now + 1000 }), { code: 'AUTH_EXPIRED' });
  assert.equal(log.length, 0);
  faults.before = () => t.mock.timers.tick(1000);
  const result = await publisher().publish({ ...draft, expiresAt: now + 2000 });
  assert.equal(result.status, 'conflict');
  assert.equal((await publisher().resume(result.id, { retry: true })).status, 'conflict');
  assert.equal(submitted.length, 1);
});

test('a withdrawal may be reconciled across restart without signing or transmitting it again', async () => {
  const { publisher, submitted, log, faults } = fixture();
  const { id } = await publisher().publish(draft);
  faults.after = () => {
    faults.read = offline;
    throw error();
  };
  assert.equal((await publisher().withdraw(id)).status, 'pending');
  delete faults.read;
  assert.equal((await publisher().resume(id, { retry: true })).status, 'withdrawn');
  assert.equal(submitted.length, 2);
  assert.equal(log.filter(action => action === 'sign').length, 2);
});

for (const exhausted of [false, true]) {
  test('pending edit can still be checked and explicitly withdrawn after '
    + (exhausted ? 'retry exhaustion' : 'authority expiry'), async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { publisher, host, channel, faults, submitted, log } = fixture();
    const { id } = await publisher().publish(draft);
    faults.before = offline;
    const pending = await publisher().edit(id, edit);
    assert.equal(pending.status, 'pending');
    if (exhausted) await publisher().resume(id, { retry: true });
    else t.mock.timers.tick(15 * 60_000);
    delete faults.before;
    const before = submitted.length;
    const old = host.get(channel.node, id).value;
    assert.equal((await publisher().resume(id, { retry: true })).reason,
      exhausted ? 'RETRY_USED' : 'AUTH_EXPIRED');
    assert.equal((await publisher(() => false).withdraw(id)).status, 'cancelled');
    assert.equal(submitted.length, before);
    assert.deepEqual(host.get(channel.node, id).value, old);
    let preview;
    const result = await publisher(input => { preview = input; return true; }).withdraw(id);
    assert.equal(preview.pendingVersion, 2);
    assert.match(preview.pendingNotice, /pending verification.*keeps its signed record.*prevents further retries/);
    assert.equal(preview.original.text, draft.text);
    assert.equal(preview.original.version, 1);
    assert.equal(result.status, 'withdrawn');
    assert.equal(result.version, 2);
    assert.equal(submitted.length, before + 1);
    assert.equal(submitted.at(-1).body.action, 'withdraw');
    assert.deepEqual(host.get(channel.node, id).value.prior, old);
    assert.equal((await publisher().resume(id, { retry: true })).status, 'withdrawn');
    assert.equal(log.filter(name => name === 'sign').length, 3);
  });
}

test('a changed journal target or signed body blocks resumption before a directory read', async () => {
  const { publisher, host, reads, submitted, faults } = fixture();
  faults.before = offline;
  const { id } = await publisher().publish(draft);
  const readCount = reads.length;
  for (const corrupt of [
    value => { value.node = 'https://different.test'; },
    value => { value.record.body.text = 'changed'; },
    value => { value.until += 1; },
  ]) {
    const broken = {
      ...host,
      get(node, key) {
        const row = host.get(node, key);
        corrupt(row.value);
        return row;
      },
    };
    await assert.rejects(publisher(() => true, broken).resume(id, { retry: true }),
      error => ['INVALID_STATE', 'INVALID_RECORD'].includes(error.code));
  }
  assert.equal(reads.length, readCount);
  assert.equal(submitted.length, 1);
});

test('maximum JSON escaping leaves room to keep the pending edit and withdraw in one host slot', async () => {
  const { publisher, host, channel, faults } = fixture();
  const wide = {
    ...draft, text: '\u001f'.repeat(4096), keywords: Array(16).fill('\u0001'.repeat(96)),
  };
  const { id } = await publisher().publish(wide);
  faults.before = offline;
  const pending = await publisher().edit(id, { ...wide, text: '\u0002'.repeat(4096) });
  assert.equal(pending.status, 'pending');
  delete faults.before;
  const withdrawal = await publisher().withdraw(id);
  assert.equal(withdrawal.status, 'withdrawn');
  const { value } = host.get(channel.node, id);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 128 * 1024);
  assert.equal(value.prior.record.body.version, 2);
  assert.deepEqual(value.prior.base, value.base);
});
