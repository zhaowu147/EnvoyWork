// 正例：显式启用，临时回环站重开原库，再关闭扩容开关。
// 反例：错值、重复、缺少前置开关均拒绝，缺少任一统计开关不输出存储行。
// 每轮只读一次入口，至多一次合成批读。失败也停子进程并清理自建库。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openRelay } from '../../test/relay.mjs';
import { observeStorage, parseOptions } from '../run.mjs';
import { launch } from './cli.mjs';

const guard = ['--store-guard', 'on'];
const metrics = ['--metrics', 'aggregate'];
const merge = ['--merge-reads', 'on'];
const sessions = ['--session-limit', '8192'];
const held = ['--mail-held-limit', '4096'];

function setup(t) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'ew-g3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = ['--db', join(root, 'directory'), '--origin', 'http://127.0.0.1:19616'];
  return { root, base, mail: ['--mail', join(root, 'mail')], mesh: ['--mesh', join(root, 'mesh')] };
}

test('G3 flags are explicit, canonical, unique and require their corresponding capabilities', t => {
  const { base, mail } = setup(t);
  const pair = [...base, '--peer', 'http://127.0.0.1:19617'];
  const ready = [...pair, '--batch-read', 'on', ...mail];
  const defaults = parseOptions(ready);
  const enabled = [...ready, ...merge, ...sessions, ...guard, ...held];
  const options = parseOptions(enabled);
  for (const [name, value] of Object.entries({
    mergeReads: true, sessionLimit: 8192, storeGuard: true, mailHeldLimit: 4096,
  })) {
    assert.ok(!Object.hasOwn(defaults, name));
    assert.equal(options[name], value);
  }
  function reject(args) {
    assert.throws(() => parseOptions(args), { message: 'INVALID_OPTIONS' });
  }
  reject([...base, ...merge]);
  reject([...pair, ...merge]);
  reject([...base, '--batch-read', 'on', ...merge]);
  reject([...base, ...held]);
  for (const flag of [merge, guard, sessions, held]) {
    reject([...enabled, ...flag]);
    reject([...ready, flag[0]]);
    const invalid = flag[1] === 'on' ? ['off', 'true', '1'] : ['0', '0' + flag[1], flag[1] + '.0', '1024', '8193'];
    for (const value of invalid) reject([...ready, flag[0], value]);
  }
  reject([...ready, '--session-limit', '4096']);
  reject([...ready, '--mail-held-limit', '8192']);
});

async function run(root, args, { batch = false, degraded = false } = {}) {
  const child = await launch(root, args);
  let err;
  let manifest;
  try {
    manifest = await child.call('/');
    if (batch) {
      const key = { owner: createOwner().owner, id: randomUUID() };
      const reply = await child.call('/v1/read', { keys: [key] });
      assert.ok(reply.items.length === 1 && reply.items[0].status === 'missing');
    }
  } finally {
    err = await child.stop();
  }
  assert.ok(!/ew1:|127\.0\.0\.1|https?:\/\//.test(err));
  if (degraded) {
    assert.ok(err.startsWith('MAIL_UNAVAILABLE\n'));
    err = err.slice('MAIL_UNAVAILABLE\n'.length);
  }
  const rows = [];
  for (const line of err.trim().split('\n').filter(Boolean)) {
    try { rows.push(JSON.parse(line)); } catch { assert.fail('unexpected diagnostic'); }
  }
  const events = rows.map(row => row.event);
  assert.equal(events.filter(event => event === 'gateway_metrics').length, Number(args.includes('--metrics')));
  const expected = args.includes('--metrics') && args.includes('--store-guard');
  assert.equal(events.filter(event => event === 'storage_metrics').length, Number(expected));
  assert.ok(events.every(event => ['gateway_metrics', 'storage_metrics'].includes(event)));
  return { manifest, usage: rows.find(row => row.event === 'storage_metrics') };
}

function checkStore(store, limit) {
  assert.ok(store.level === 'ok' && store.sessionLimit === limit);
  assert.ok(store.active === 0 && store.retained === 0);
  assert.ok(Number.isSafeInteger(store.pageCount) && store.pageCount > 0);
  assert.ok(Number.isSafeInteger(store.freePages) && store.freePages >= 0);
  assert.equal(store.usedPages, store.pageCount - store.freePages);
}

test('storage summary needs both switches and omits unconfigured stores', async t => {
  const { root, base } = setup(t);
  for (const flags of [[], guard, metrics]) await run(root, [...base, ...flags]);
  const { usage } = await run(root, [...base, ...guard, ...metrics]);
  assert.ok(Object.keys(usage).sort().join() === 'directory,event');
  checkStore(usage.directory, 4096);
});

test('paired CLI opens all stores, reopens existing files and restores defaults without changing identity', async t => {
  const { root, base, mesh, mail } = setup(t);
  const peer = await openRelay(t);
  const common = [...base, '--peer', peer.url, '--batch-read', 'on', '--single-read-reserve', '8',
    ...mesh, ...mail, ...guard, ...metrics];
  const existing = ['--store-mode', 'existing', '--mail-mode', 'existing'];
  let first;
  for (const [mode, expanded] of [[[], true], [existing, true], [existing, false]]) {
    const flags = expanded ? [...sessions, ...merge, ...held] : [];
    const { manifest, usage } = await run(root, [...common, ...mode, ...flags], { batch: true });
    first ??= manifest;
    assert.ok(manifest.mail.key === first.mail.key && manifest.mesh.card.body.key === first.mesh.card.body.key);
    checkStore(usage.directory, expanded ? 8192 : 4096);
    checkStore(usage.mesh, expanded ? 8192 : 4096);
    assert.equal(usage.mail.heldLimit, expanded ? 4096 : 1024);
    assert.ok(usage.mail.held === 0 && usage.mail.pending === 0);
  }
});

test('missing existing mailbox stays absent and is reported separately from healthy storage', async t => {
  const { root, base, mail } = setup(t);
  const args = [...base, ...mail, '--mail-mode', 'existing', ...held, ...guard, ...metrics];
  const { manifest, usage } = await run(root, args, { degraded: true });
  assert.ok(!Object.hasOwn(manifest, 'mail') && !existsSync(mail[1]));
  assert.ok(usage.mail.unavailable === true && Object.keys(usage.mail).length === 1);
  checkStore(usage.directory, 4096);
});

test('storage samples are bounded, redact unexpected fields and isolate provider or pipe failure', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const server = new EventEmitter();
  const output = new EventEmitter();
  const db = openDirectory({ path: ':memory:', storeGuard: true });
  t.after(() => db.close());
  let samples = 0;
  const directory = {
    usage() {
      samples++;
      return { ...db.usage(), extra: 'never-print' };
    },
  };
  const mesh = { usage() { throw new Error('never-print'); } };
  const mail = { usage: () => ({ held: 'never-print' }) };
  let completed;
  const rows = [];
  output.write = (line, done) => {
    assert.ok(!line.includes('never-print') && line.split('\n').length === 2);
    rows.push(JSON.parse(line));
    completed = done;
  };
  observeStorage(server, { directory, mesh, mail }, output);
  server.emit('listening');
  t.mock.timers.tick(59_999);
  assert.equal(samples, 0);
  t.mock.timers.tick(1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'storage_metrics');
  checkStore(rows[0].directory, 4096);
  assert.deepEqual(rows[0].mesh, { unavailable: true });
  assert.deepEqual(rows[0].mail, { unavailable: true });
  t.mock.timers.tick(120_000);
  assert.equal(samples, 1);
  const broken = new Error('broken pipe');
  completed(broken);
  output.emit('error', broken);
  assert.equal(output.listenerCount('error'), 0);
  output.writableNeedDrain = true;
  t.mock.timers.tick(60_000);
  assert.equal(samples, 1);
  output.writableNeedDrain = false;
  server.emit('close');
  completed();
  t.mock.timers.tick(60_000);
  assert.equal(samples, 2);
  assert.equal(output.listenerCount('error'), 0);
});
