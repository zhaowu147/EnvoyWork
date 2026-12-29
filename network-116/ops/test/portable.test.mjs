import assert from 'node:assert/strict';
import {
  existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { exchange } from '../../test/clients.mjs';
import { openRelay } from '../../test/relay.mjs';
import { database, isolatedRuntime } from '../../test/runtime.mjs';
import { FILES, ASSISTANT_FILES } from '../files.mjs';
import { parseOptions } from '../run.mjs';
import { launch } from './cli.mjs';

const origin = 'http://127.0.0.1:31000';
const existing = ['--store-mode', 'existing'];
const enable = (file, node = origin) => ['--origin', node, '--portable', file];
const sources = list => list.flatMap(node => ['--portable-neighbor', node]);

test('portable sources and storage require independent, explicit authorization', () => {
  const nodes = Array.from({ length: 9 }, (_, i) => 'http://127.0.0.1:' + (31001 + i));
  const db = ['--db', 'posts'];
  const on = [...db, ...enable('public')];
  const off = parseOptions([...db, '--origin', origin, '--mesh', 'mesh', '--neighbor', nodes[0]]);
  assert.ok(!('portable' in off) && !('portableNeighbors' in off));
  assert.deepEqual(parseOptions(on).portableNeighbors, []);
  const eight = nodes.slice(1).reverse();
  const options = parseOptions([...on, ...sources(eight), '--mesh', 'mesh', '--neighbor', nodes[0]]);
  assert.equal(options.portable, resolve('public'));
  assert.deepEqual(options.portableNeighbors, eight);
  assert.deepEqual(options.neighbors, [nodes[0]]);
  for (const args of [
    [...db, '--portable', 'public'],
    [...db, ...enable('public', origin + '/')],
    [...db, '--origin', origin, '--mesh', 'mesh', ...sources([nodes[0]])],
    [...on, '--neighbor', nodes[0]],
    [...on, '--portable', 'again'],
    [...on, '--portable-neighbor'],
    [...on, ...sources(nodes)],
    [...on, ...sources([nodes[1], nodes[1]])],
    ...[origin, nodes[0] + '/', nodes[0] + '?query', nodes[0] + '/posts'].map(node => [...on, ...sources([node])]),
    [...on, '--mesh', 'sub/../public'],
    [...on, '--mail', './public', '--mail-mode', 'existing'],
    [...on, '--proxy-socket', resolve('public')],
    ...['./posts', ':memory:', 'file:public', 'posts-wal', 'public-shm', 'public-journal', 'public.116-lock']
      .map(file => [...db, ...enable(file)]),
  ]) assert.throws(() => parseOptions(args), { message: 'INVALID_OPTIONS' });
});

test('only the signed portable format and guide are shared across the two roles', () => {
  const shared = ['core/portable.md', 'core/portable.mjs'];
  const portable = path => path.includes('portable');
  assert.deepEqual(FILES.filter(portable), [...shared, 'directory/portable.mjs', 'gateway/portable.mjs']);
  assert.deepEqual(ASSISTANT_FILES.filter(portable), [
    'assistant/portable/README.md', 'assistant/portable/index.mjs', ...shared,
  ]);
});

test('a portable store has its own lock, format and identity even with mesh and mail enabled', async t => {
  const kit = await isolatedRuntime(t);
  const [db, mesh, mail, file, spare, other] = ['db', 'mesh', 'mail', 'portable', 'spare', 'other']
    .map(name => join(kit.state, name));
  const args = [...enable(file), '--mesh', mesh, '--mail', mail];
  const server = await kit.start(t, db, ...args);
  const card = async service => (await exchange(service.url, '/v11/info')).portable.card.body;
  const first = await card(server);
  const old = await exchange(server.url, '/');
  assert.ok(first.key && first.key !== old.mesh.card.body.key && first.key !== old.mail.key);
  assert.ok(first.peer === null && first.mailKey === null && !first.neighbors.length);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  kit.rejectStart(spare, { extra: enable(file) });
  assert.ok(!existsSync(spare), 'store opened before all locks were acquired');
  await server.stop('SIGKILL');

  for (const wrong of [db, mesh, mail]) kit.rejectStart(spare, { extra: enable(wrong) });
  kit.rejectStart(file);
  kit.rejectStart(db, { extra: ['--origin', origin, '--mesh', file] });
  kit.rejectStart(db, { extra: ['--mail', file] });
  const reject = () => kit.rejectStart(db, { extra: [...enable(other), ...existing] });
  reject();
  assert.ok(!existsSync(other) && !existsSync(other + '.116-lock'));
  for (const content of ['', 'invalid']) {
    writeFileSync(other, content, { mode: 0o600 });
    reject();
    assert.equal(readFileSync(other, 'utf8'), content);
    unlinkSync(other);
  }
  for (const link of [linkSync, symlinkSync]) {
    link(file, other);
    reject();
    unlinkSync(other);
  }

  const restart = await kit.start(t, db, ...args, ...existing, '--mail-mode', 'existing');
  const next = await card(restart);
  const current = await exchange(restart.url, '/');
  assert.ok(next.key === first.key && next.epoch !== first.epoch);
  assert.ok(current.mesh.card.body.key === old.mesh.card.body.key && current.mail.key === old.mail.key);
  await restart.stop('SIGINT');
});

test('guarded portable usage reports only its own bounded catalog counters', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-usage-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--db', 'db', ...enable('portable'), '--store-guard', 'on', '--session-limit', '8192'];
  for (const metrics of [[], ['--metrics', 'aggregate']]) {
    const service = await launch(root, [...args, ...metrics]);
    const err = await service.stop();
    if (!metrics.length) {
      assert.equal(err, '');
      continue;
    }
    assert.ok(!/ew1:|127\.0\.0\.1|https?:\/\//.test(err));
    const rows = err.trim().split('\n').map(line => JSON.parse(line));
    const usage = rows.find(row => row.event === 'storage_metrics');
    assert.deepEqual(Object.keys(usage).sort(), ['directory', 'event', 'portable']);
    assert.deepEqual(Object.keys(usage.portable), Object.keys(usage.directory));
    assert.equal(usage.portable.sessionLimit, 8192);
    assert.equal(usage.portable.level, 'ok');
  }
});

async function until(check) {
  const end = performance.now() + 5000;
  while (!await check()) {
    assert.ok(performance.now() < end, 'portable receiver did not settle');
    await sleep(50);
  }
}

test('isolated packages resume after a missed withdrawal and can disable only v11', async t => {
  const kit = await isolatedRuntime(t, { assistant: true });
  const load = path => import(pathToFileURL(join(kit.client, path)));
  const { connect, connectPortable, createPortablePublisher } = await load('assistant/index.mjs');
  assert.equal(typeof createPortablePublisher, 'function');
  const { createOwner, signPost } = await load('core/index.mjs');
  const { signPortable } = await load('core/portable.mjs');
  const upstream = await openRelay(t);
  const replica = await openRelay(t);
  const a = database(kit, 'a');
  const b = database(kit, 'b');
  const source = await kit.start(t, a, ...enable(a + '.public', upstream.url));
  upstream.routeTo(source.url);
  const follow = [...enable(b + '.public', replica.url), ...sources([upstream.url])];
  const start = async (...args) => {
    const child = await kit.start(t, b, '--mesh', b + '.mesh', ...args);
    replica.routeTo(child.url);
    return child;
  };
  const follower = await start(...follow);
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'common' };
  const body = { ...key, action: 'publish', audience: 'public', contact: false,
    version: 1, keywords: [], text: 'Legacy copy', expiresAt: null };
  const legacy = signPost(body, privateKey);
  const portable = signPortable({ ...body, text: 'Portable copy', portable: 1 }, privateKey);
  const original = await connectPortable(upstream.url);
  const reader = await connectPortable(replica.url);
  const old = await connect(replica.url);
  for (const [path, input] of [['/v1/submit', portable], ['/v11/submit', legacy]]) {
    const error = await exchange(replica.url, path, { input, status: 400 });
    assert.equal(error.error, 'INVALID_RECORD');
  }
  assert.equal((await old.submit(legacy)).status, 'stored');
  await until(() => upstream.report().portableWaiting === 1);
  assert.equal((await original.submit(portable)).status, 'stored');
  await until(async () => (await reader.read(key)).record?.signature === portable.signature);
  assert.ok((await old.read(key)).record.signature === legacy.signature);
  assert.equal((await old.search({ terms: ['portable'] })).records.length, 0);
  assert.equal((await reader.search({ terms: ['legacy'] })).records.length, 0);
  assert.equal((await exchange(replica.url, '/v6/search', { input: { terms: ['portable'] } })).records.length, 0);
  await until(() => upstream.report().portableWaiting === 1);
  await follower.stop();
  await until(() => upstream.report().portableWaiting === 0);

  const withdrawal = signPortable({ ...key, action: 'withdraw', portable: 1, version: 2 }, privateKey);
  assert.equal((await original.submit(withdrawal)).status, 'withdrawn');
  const restarted = await start(...follow, ...existing);
  const resumed = await connectPortable(replica.url);
  await until(async () => (await resumed.read(key)).record?.signature === withdrawal.signature);
  assert.equal((await resumed.read(key)).status, 'withdrawn');
  assert.equal((await resumed.search({ terms: ['portable'] })).records.length, 0);
  assert.ok(upstream.report().portableChanges > 0 && upstream.report().meshChanges === 0);
  await restarted.stop();
  await source.stop();

  const disabled = await start('--origin', replica.url, ...existing);
  for (const action of ['info', 'search', 'read', 'submit', 'changes']) {
    const input = action === 'info' ? undefined : {};
    const result = await exchange(replica.url, '/v11/' + action, { input, status: 404 });
    assert.deepEqual(result, { error: 'UNSUPPORTED' });
  }
  const legacyOnly = await connect(replica.url);
  assert.ok((await legacyOnly.read(key)).record.signature === legacy.signature);
  await disabled.stop();
  const standalone = await start(...enable(b + '.public', replica.url), ...existing);
  const restored = await connectPortable(replica.url);
  assert.ok((await restored.read(key)).record.signature === withdrawal.signature);
  await standalone.stop();
});
