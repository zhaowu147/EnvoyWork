import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkSuccess, operate, privateSpace } from './actors.mjs';
import { openRelay } from './relay.mjs';
import { isolatedRuntime } from './runtime.mjs';

const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];
const original = {
  text: '在京都经营过民宿，中日双语', keywords: ['民泊運営'],
  audience: 'public', expiresAt: null, contact: false,
};
const edited = { ...original, text: '在大阪经营过民宿，中日双语' };
const kyoto = { terms: ['京都', '民泊運営'] };

async function find(kit, entry, query, expected, draft) {
  const { result, error } = await operate(kit, { action: 'find', entry, query });
  assert.equal(error, undefined);
  assert.equal(result.node, new URL(entry).origin);
  assert.equal(result.status, expected ? 'found' : 'empty');
  assert.equal(result.cursor, null);
  if (expected) {
    const { owner, id, version } = expected;
    assert.equal(result.records.length, 1);
    assert.deepEqual(result.records[0].body, { ...draft, action: 'publish', owner, id, version });
    assert.ok(result.records[0].signature);
  } else {
    assert.deepEqual(result.records, []);
  }
}

async function journey(t, kit, index) {
  const server = await kit.start(t, join(kit.state, 'entry-' + index + '.sqlite'));
  const entry = server.url + entries[index];
  const reader = server.url + entries[(index + 1) % entries.length];
  await find(kit, entry, kyoto);
  const file = privateSpace(kit, 'owner-' + index);
  const publish = { entry, action: 'publish', draft: original };
  const unsigned = await operate(kit, publish);
  assert.equal(unsigned.result?.status, 'draft');
  const denied = await operate(kit, { ...publish, file, create: true }, () => false);
  assert.equal(denied.result?.status, 'cancelled');
  assert.deepEqual(denied.identity, { state: 'new' });
  await find(kit, reader, kyoto);

  const accepted = await operate(kit, { ...publish, file }, () => true);
  const first = checkSuccess(accepted, 'published', server.url, 1);
  await find(kit, reader, kyoto, first, original);
  const { result: list } = await operate(kit, { entry, file, action: 'list' });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, first.id);
  assert.equal(list[0].status, 'published');

  const change = { entry, file, id: first.id, action: 'edit', draft: edited };
  const second = checkSuccess(await operate(kit, change, () => true), 'published', server.url, 2, first);
  await find(kit, reader, kyoto);
  const osaka = { terms: ['大阪'] };
  await find(kit, entry, osaka, second, edited);
  const remove = { entry, file, id: first.id, action: 'withdraw' };
  const withdrawn = await operate(kit, remove, preview => {
    assert.ok(JSON.stringify(preview).includes(edited.text));
    return true;
  });
  checkSuccess(withdrawn, 'withdrawn', server.url, 3, first);
  await find(kit, reader, osaka);
  await server.stop();
}

async function recover(t, kit, fault) {
  const relay = await openRelay(t);
  const db = join(kit.state, fault + '.sqlite');
  const file = privateSpace(kit, 'owner-' + fault);
  const start = async () => {
    const server = await kit.start(t, db, '--origin', relay.url);
    relay.routeTo(server.url);
    return server;
  };
  const server = await start();
  const entry = relay.url + '/';
  const publish = { entry, file, action: 'publish', create: true, draft: original };
  relay.dropNextSubmit(fault);
  const pending = await operate(kit, publish, () => true);
  assert.equal(pending.result?.status, 'pending');
  const { id } = pending.result;
  assert.ok(id);
  assert.equal(relay.report().attempts, 1);
  assert.equal(relay.report().forwarded, fault === 'after' ? 1 : 0);
  const offline = await operate(kit, { entry, action: 'find', query: kyoto });
  assert.equal(offline.error, 'UNAVAILABLE');
  await server.stop('SIGKILL');

  const restarted = await start();
  relay.offline(false);
  const mcp = relay.url + '/mcp';
  const list = await operate(kit, { entry: mcp, file, action: 'list' });
  assert.equal(list.result.length, 1);
  assert.equal(list.result[0].id, id);
  assert.equal(list.result[0].status, 'pending');
  assert.deepEqual(list.identity, pending.identity);

  const check = { entry: mcp, file, id, action: 'resume' };
  let recovered = await operate(kit, check);
  assert.equal(relay.report().attempts, 1, 'read-only reconciliation resubmitted');
  if (fault === 'before') {
    assert.equal(recovered.result?.status, 'pending');
    const retry = { ...check, entry: relay.url + '/agent/v1/SKILL.md', retry: true };
    recovered = await operate(kit, retry);
    const { attempts, hashes } = relay.report();
    assert.equal(attempts, 2);
    assert.equal(hashes[0], hashes[1], 'retry changed the signed HTTP payload');
  }
  assert.equal(relay.report().forwarded, 1);
  const first = checkSuccess(recovered, 'published', relay.url, 1, { owner: pending.identity.owner, id });
  await find(kit, entry, kyoto, first, original);
  const change = { entry: mcp, file, id, action: 'edit', draft: edited };
  checkSuccess(await operate(kit, change, () => true), 'published', relay.url, 2, first);
  const remove = { entry: relay.url + '/agent/v1/SKILL.md', file, id, action: 'withdraw' };
  checkSuccess(await operate(kit, remove, () => true), 'withdrawn', relay.url, 3, first);
  assert.equal(relay.report().forwarded, 3);
  await find(kit, mcp, { terms: ['大阪'] });
  await restarted.stop();
}

test('116 optional assistant and service run as independent releases', { timeout: 120_000 }, async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  for (const [index, entry] of entries.entries()) {
    await t.test('only ' + entry + ' for publishing, another entry for anonymous reads',
      sub => journey(sub, kit, index));
  }
  for (const fault of ['before', 'after']) {
    await t.test('connection lost ' + fault + ' server acceptance, restart both processes and change entry',
      sub => recover(sub, kit, fault));
  }
  await t.test('abrupt assistant exit before delivery preserves the exact signed operation', async sub => {
    const relay = await openRelay(sub);
    const server = await kit.start(sub, join(kit.state, 'abrupt.sqlite'), '--origin', relay.url);
    relay.routeTo(server.url);
    const file = privateSpace(kit, 'abrupt');
    const entry = relay.url + '/';
    const publish = { file, entry, create: true, action: 'publish', draft: original };
    let id;
    await operate(kit, publish, preview => {
      id = preview.id;
      return true;
    }, relay);
    assert.equal(relay.report().forwarded, 0);
    relay.offline(false);
    const reopen = { file, entry: relay.url + '/agent/v1/SKILL.md' };
    const state = await operate(kit, { ...reopen, action: 'list' });
    assert.equal(state.result.length, 1);
    assert.equal(state.result[0].status, 'pending');
    assert.equal(state.result[0].id, id);
    const resume = { ...reopen, id, action: 'resume' };
    assert.equal((await operate(kit, resume)).result.status, 'pending');
    assert.equal(relay.report().attempts, 1);
    const retry = await operate(kit, { ...resume, retry: true });
    const published = checkSuccess(retry, 'published', relay.url, 1, { id, owner: state.identity.owner });
    const { attempts, forwarded, hashes } = relay.report();
    assert.equal(attempts, 2);
    assert.equal(forwarded, 1);
    assert.equal(hashes[0], hashes[1]);
    await find(kit, relay.url + '/mcp', kyoto, published, original);
    await server.stop();
  });
  await t.test('a competing edit during confirmation cannot overwrite the new version', async sub => {
    const server = await kit.start(sub, join(kit.state, 'race.sqlite'));
    const file = privateSpace(kit, 'competing');
    const entry = server.url + '/';
    const publish = { file, entry, create: true, action: 'publish', draft: original };
    const first = checkSuccess(await operate(kit, publish, () => true), 'published', server.url, 1);
    const change = { file, entry, action: 'edit', id: first.id, draft: edited };
    const competing = { ...original, text: '在奈良经营过民宿，中日双语' };
    const winner = { ...change, entry: server.url + '/mcp', draft: competing };
    let newer;
    const outdated = await operate(kit, change, async () => {
      newer = checkSuccess(await operate(kit, winner, () => true), 'published', server.url, 2, first);
      return true;
    });
    assert.ok(outdated.error === 'CONFLICT' || outdated.result?.status === 'conflict');
    await find(kit, entry, { terms: ['奈良'] }, newer, competing);
    await find(kit, entry, { terms: ['大阪'] });

    const other = await kit.start(sub, join(kit.state, 'other.sqlite'));
    const isolated = await operate(kit, { entry: other.url + '/', file, action: 'list' });
    assert.deepEqual(isolated.result, []);
    await find(kit, other.url + '/', { terms: ['奈良'] });
    await other.stop();
    await server.stop();
  });
  await t.test('missing host is never silently replaced', async sub => {
    const server = await kit.start(sub, join(kit.state, 'missing.sqlite'));
    const file = privateSpace(kit, 'missing');
    const response = await operate(kit, {
      entry: server.url + '/', file, create: false, action: 'publish', draft: original,
    });
    assert.ok(response.error && response.error !== 'UNEXPECTED_FAILURE');
    assert.deepEqual(readdirSync(dirname(file)), []);
    await find(kit, server.url + '/mcp', kyoto);
    await server.stop();
  });
});
