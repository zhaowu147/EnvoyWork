import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { exchange } from './clients.mjs';
import { delivered, participant, refused, session, stored } from './mail-session.mjs';
import { openRelay } from './relay.mjs';
import { boot, database, isolatedRuntime } from './runtime.mjs';

const entries = ['/', '/agent/v1/SKILL.md', '/mcp'];
const mailbox = db => join(dirname(db), 'mail.sqlite');

test('without --mail the service offers discovery alone and creates no mailbox', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const { connect } = await import(pathToFileURL(join(kit.client, 'assistant/index.mjs')).href);
  const db = database(kit, 'discovery');
  const server = await kit.start(t, db);
  const home = await exchange(server.url, '/');
  assert.ok(!Object.hasOwn(home, 'mail') && !Object.hasOwn(home.endpoints, 'mail'));
  for (const path of entries) {
    const channel = await connect(server.url + path);
    assert.ok(!Object.hasOwn(channel, 'mail') && !Object.hasOwn(channel, 'mailKey'));
    const page = await channel.search({ terms: ['合成'] });
    assert.equal(page.records.length, 0);
  }
  await exchange(server.url, '/v5/mail', { input: {}, status: 404 });
  await server.stop();
  assert.ok(!existsSync(mailbox(db)));
});

for (const path of entries) {
  test('offline question, explicit reply and stop using only ' + path, { timeout: 60_000 }, async t => {
    const options = session();
    const kit = await isolatedRuntime(t, { assistant: true });
    const site = await openRelay(t, { privateText: options.marker });
    const db = database(kit, 'single');
    const launch = async () => {
      const server = await kit.start(t, db, '--origin', site.url, '--mail', mailbox(db));
      site.routeTo(server.url);
      return server;
    };
    let server = await launch();
    const person = (name, create = false) => participant(t, kit, options, name, site.url + path, create);
    let recipient = await person('recipient', true);
    const post = await recipient('publish', { grant: true });
    assert.equal(post.status, 'published');
    await recipient('close');

    let sender = await person('sender', true);
    assert.deepEqual(await sender('discover'), { status: 'found', sites: 1 });
    refused(await sender('ask'));
    assert.equal(site.mail().put, 0);
    const ask = await sender('ask', { grant: true });
    stored(ask);
    const { thread, mid } = ask;
    const action = { thread, grant: true };
    refused(await sender('ask', { grant: true }));
    refused(await sender('say', action));
    assert.equal(site.mail().put, 1);
    await sender('close');

    // Both clients and the service restart, preserving all three private stores.
    const identity = (await exchange(site.url, '/')).mail.key;
    await server.stop('SIGKILL');
    server = await launch();
    assert.ok((await exchange(site.url, '/')).mail.key === identity);
    recipient = await person('recipient');
    delivered(await recipient('receive'), ask, 'ask');
    assert.equal((await recipient('receive')).letters.length, 0);
    sender = await person('sender');
    assert.equal((await sender('status', { mid })).status, 'taken');
    refused(await sender('say', action));
    assert.equal(site.mail().put, 1);

    const answer = await recipient('accept', action);
    stored(answer);
    refused(await sender('say', action));
    delivered(await sender('receive'), answer, 'accept');
    assert.equal((await recipient('withdraw', { id: post.id, grant: true })).status, 'withdrawn');
    refused(await sender('ask', { grant: true }));
    const next = await sender('say', action);
    stored(next);
    delivered(await recipient('receive'), next, 'say');
    const stop = await recipient('stop', action);
    stored(stop);
    delivered(await sender('receive'), stop, 'stop');
    refused(await sender('say', action));
    assert.equal(site.mail().put, 4);
    assert.equal(site.mail().leaks, 0);
    await sender('close');
    sender = await person('sender');
    assert.deepEqual((await sender('history', { thread })).kinds, ['ask', 'accept', 'say', 'stop']);
    refused(await sender('say', action));
    await Promise.all([sender('close'), recipient('close')]);
    await server.stop();
  });
}

test('a lost storage receipt is resolved by status without sending a second packet', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const options = session();
  const site = await openRelay(t, { privateText: options.marker });
  const db = database(kit, 'receipt');
  const server = await kit.start(t, db, '--origin', site.url, '--mail', mailbox(db));
  site.routeTo(server.url);
  const recipient = await participant(t, kit, options, 'recipient', site.url, true);
  const sender = await participant(t, kit, options, 'sender', site.url + '/mcp', true);
  assert.equal((await recipient('publish', { grant: true })).status, 'published');
  assert.equal((await sender('discover')).status, 'found');
  site.dropNextReceipt();
  const question = await sender('ask', { grant: true });
  assert.ok(question.mid && ['unknown', 'pending'].includes(question.status));
  const status = await sender('retry', { mid: question.mid, grant: true });
  assert.equal(status.status, 'stored');
  assert.ok(site.mail().status > 0);
  assert.equal(site.mail().put, 1);
  delivered(await recipient('receive'), question, 'ask');
  const action = { thread: question.thread, grant: true };
  const rejected = await recipient('reject', action);
  stored(rejected);
  delivered(await sender('receive'), rejected, 'reject');
  refused(await sender('say', action));
  assert.equal(site.mail().put, 2);
  assert.equal(site.mail().leaks, 0);
  await Promise.all([sender('close'), recipient('close')]);
  await server.stop();
});

test('a changed service key at the same origin cannot inherit an earlier public route', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const options = session();
  const site = await openRelay(t, { privateText: options.marker });
  const db = database(kit, 'replacement');
  async function start(path) {
    const service = await kit.start(t, db, '--origin', site.url, '--mail', path);
    site.routeTo(service.url);
    return service;
  }
  const first = await start(mailbox(db));
  const key = (await exchange(site.url, '/')).mail.key;
  const recipient = await participant(t, kit, options, 'recipient', site.url, true);
  assert.equal((await recipient('publish', { grant: true })).status, 'published');
  await recipient('close');
  await first.stop();

  const replacement = await start(join(dirname(db), 'replacement.sqlite'));
  assert.ok(key !== (await exchange(site.url, '/')).mail.key);
  const sender = await participant(t, kit, options, 'sender', site.url, true);
  assert.equal((await sender('discover')).status, 'found');
  refused(await sender('ask', { grant: true }));
  assert.equal(site.mail().put, 0);
  await sender('close');
  await replacement.stop();
});

async function pairedQuestion(t, pauseReverse = false) {
  const kit = await isolatedRuntime(t, { assistant: true });
  const options = session();
  const a = await openRelay(t, { privateText: options.marker });
  const b = await openRelay(t, { privateText: options.marker });
  const dbA = database(kit, 'left');
  const dbB = database(kit, 'right');
  const start = (site, peer, db) => boot(t, kit, site, peer, db, '--mail', mailbox(db));
  b.pauseChanges(pauseReverse);
  const startA = () => start(a, b, dbA);
  const startB = () => start(b, a, dbB);
  const stopA = await startA();
  const stopB = await startB();
  const recipientAtA = create => participant(t, kit, options, 'recipient', a.url + '/mcp', create, b.url);
  const recipientAtB = () => participant(t, kit, options, 'recipient', b.url, false, a.url);
  const recipient = await recipientAtA(true);
  const post = await recipient('publish', { grant: true });
  assert.equal(post.status, 'published');
  await recipient('close');
  const sender = await participant(t, kit, options, 'sender', b.url + '/agent/v1/SKILL.md', true, a.url);
  const deadline = performance.now() + 10_000;
  while ((await sender('discover')).status !== 'found') {
    if (performance.now() >= deadline) assert.fail('pair failed to confirm the public contact');
    await delay(100);
  }
  const question = await sender('ask', { grant: true });
  stored(question, 2);
  assert.ok(a.mail().lastPacket && a.mail().lastPacket === b.mail().lastPacket);
  // The reverse-fault case deliberately makes B's entire feed unreachable.
  for (const site of pauseReverse ? [a] : [a, b]) {
    const page = await exchange(site.url, '/v3/changes', {
      input: { lane: 'state', after: 0, limit: 32 },
    });
    assert.equal(page.items.length, 1);
    assert.ok(!JSON.stringify(page).includes(options.marker));
    assert.ok(!JSON.stringify(page).includes(question.mid));
  }
  return { a, b, startA, startB, stopA, stopB, recipientAtA, recipientAtB, sender, post, question };
}

test('two independent stores, no reachability, one surviving copy and delayed cleanup', async t => {
  const { a, b, startA, startB, stopA, stopB, recipientAtA, sender, question } = await pairedQuestion(t);
  let recipient = await recipientAtA(false);
  await Promise.all([stopA(), stopB()]);
  const unavailable = await recipient('receive');
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.available, 0);
  const closeA = await startA();
  const partial = await recipient('receive');
  delivered(partial, question, 'ask');
  assert.equal(partial.available, 1);
  assert.equal(partial.total, 2);
  assert.equal(a.mail().ack, 1);
  await recipient('close');
  const closeB = await startB();
  recipient = await recipientAtA(false);
  const after = await recipient('receive');
  assert.equal(after.letters.length, 0);
  assert.equal(after.available, 2);
  assert.ok(b.mail().ack >= 1);
  assert.deepEqual(await recipient('remaining'), { available: 2, total: 2, remaining: 0 });
  const taken = await sender('status', { mid: question.mid });
  assert.equal(taken.status, 'taken');
  assert.equal(taken.copies, 2);
  assert.equal(a.mail().leaks + b.mail().leaks, 0);
  await Promise.all([sender('close'), recipient('close')]);
  await Promise.all([closeA(), closeB()]);
});

test('a local withdrawal at the offline site vetoes an earlier ask on the stale mirror', async t => {
  const { a, b, stopA, stopB, recipientAtA, recipientAtB, sender, post } = await pairedQuestion(t, true);
  const author = await recipientAtB();
  assert.equal((await author('withdraw', { grant: true, id: post.id })).status, 'withdrawn');
  await author('close');
  const reader = await recipientAtA(false);
  await stopB();
  const stale = await exchange(a.url, '/v1/search', { input: { terms: ['合成民宿翻译'] } });
  assert.ok(stale.records.length === 1 && stale.records[0].body.id === post.id);
  const result = await reader('receive');
  assert.equal(result.available, 1);
  assert.equal(result.letters.length, 0);
  assert.equal(a.mail().discard, 1);
  assert.equal(a.mail().ack + b.mail().ack, 0);
  await Promise.all([reader('close'), sender('close')]);
  await stopA();
});
