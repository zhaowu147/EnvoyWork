// Cross-version compatibility, not the load test. Independent witnesses and
// originals run under the G7 display drill's ordinary process permissions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fleet } from '../interop/display/fleet.mjs';
import { load } from '../interop/offline/sites.mjs';
import { isolatedRuntime } from '../test/runtime.mjs';
import { previous } from './test/previous.mjs';

const frozen = {
  server: '1127a2f037f73919d81d604e3a81d9ebbeca0ce2cea3ffa202e9f7ad244c42bf',
  assistant: '15377e7f8c5aaf220b38c186f723831d731995531de45468a5062f38ed463b1f',
};

async function ready(check) {
  const end = performance.now() + 8000;
  do {
    if (await check()) return;
    await delay(80);
  } while (performance.now() < end);
  assert.fail('public state did not settle');
}

async function publish(stack, root, server, assistant, signal) {
  mkdirSync(root, { mode: 0o700 });
  const sites = await fleet(stack, root, server, signal);
  const { createOwner, pairId, signPost } = await load(assistant, 'core/index.mjs');
  const { readWitness } = await load(assistant, 'transport/witness.mjs');
  const { connectMeshNode } = await load(assistant, 'assistant/index.mjs');
  const binding = await sites.startWitness('create');
  await sites.startPair(binding);
  const pair = pairId(sites.a, sites.b);
  const { owner, privateKey } = createOwner();
  const key = { pair, owner, id: 'entry' };
  const record = signPost({
    ...key, action: 'publish', version: 1, text: 'sample',
    keywords: [], audience: 'public', contact: false, expiresAt: null,
  }, privateKey);
  const left = await connectMeshNode(sites.a);
  assert.equal((await left.submit(record)).status, 'stored');
  await ready(async () => (await readWitness(binding, key))?.signature === record.signature);
  return { sites, pin: { ...binding, pair, key: sites.key }, signature: record.signature };
}

async function checkReader(assistant, origin, groups) {
  const { connectMeshNode } = await load(assistant, 'assistant/index.mjs');
  const channel = await connectMeshNode(origin);
  assert.equal(channel.display, 1);
  const expected = groups.map(group => group.signature);
  await ready(async () => {
    const page = await channel.meshSearch({ terms: ['sample'], display: 1 });
    return page.records.length === expected.length && page.proofs.every(Boolean);
  });
  const reader = join(import.meta.dirname, 'test/g7-reader.mjs');
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + reader, reader,
  ], { cwd: assistant, env: {}, stdio: ['pipe', 'ignore', 'ignore'], timeout: 20000, killSignal: 'SIGKILL' });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({ origin, expected, displays: groups.map(group => group.pin) }));
  assert.deepEqual(await closed, [0, null]);
  return channel.card.body.key;
}

test('G8 reader on a G7 index and G7 reader on a two-group G8 index', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const old = previous(kit.root, 'g7', frozen);
  const signal = AbortSignal.timeout(60000);
  await using stack = new AsyncDisposableStack();
  const primary = join(kit.state, 'one');
  const first = await publish(stack, primary, old.server, old.assistant, signal);
  await first.sites.startIndex(first.pin);
  const origin = first.sites.index;
  const originalKey = await checkReader(kit.client, origin, [first]);
  await first.sites.stopIndex();

  const second = await publish(stack, join(kit.root, 'two'), join(kit.root, 'server'), kit.client, signal);
  // Reuse only the stopped index's private directory from the G7 fixture.
  // The original and witness stores are siblings outside this process's grant.
  const state = join(primary, 'index');
  const groups = [first, second];
  const flags = groups.flatMap(({ sites, pin }, i) => [
    '--neighbor', sites.a, '--display-group', i ? 'create' : 'existing',
    join(state, i ? 'second.db' : 'display.db'),
    pin.node, pin.pair, pin.stamp, pin.key,
  ]);
  const site = await kit.startAt(t, join(state, 'posts.db'), new URL(origin).port, '--origin', origin,
    '--mesh', join(state, 'index.db'), '--store-mode', 'existing', ...flags);
  stack.defer(site.stop);
  assert.ok(await checkReader(old.assistant, origin, groups) === originalKey);
});
