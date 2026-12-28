import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { mailId, hashMail } from '../../core/mail.mjs';
import { openRelay } from '../../test/relay.mjs';
import { parseOptions } from '../run.mjs';
import { launch } from './cli.mjs';

function setup(t) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'ew-g1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'run'), { mode: 0o700 });
  const db = join(root, 'posts');
  const socket = join(root, 'run', 'entry');
  return { root, db, socket, args: ['--db', db, '--origin', 'http://127.0.0.1:19616'] };
}

test('G1 switches are independent, explicit, single-use and restricted to their respective transports', t => {
  const { db, socket, args } = setup(t);
  const pair = [...args, '--peer', 'http://127.0.0.1:19617'];
  const valid = [
    ...pair, '--batch-read', 'on', '--proxy-socket', socket,
    '--metrics', 'aggregate', '--mail', 'box', '--mail-mode', 'existing',
  ];
  const options = parseOptions(valid);
  assert.ok(options.batchRead && options.metrics && options.existing && options.proxySocket === socket);
  for (const bad of [
    [...args, '--batch-read', 'on'], [...pair, '--batch-read', 'true'],
    [...args, '--metrics', 'raw'], [...args, '--mail-mode', 'existing'],
    [...args, '--mail', 'box', '--mail-mode', 'new'],
    ['--db', db, '--proxy-socket', socket],
    [...valid, '--port', '0'], [...args, '--proxy-socket', db],
    [...args, '--mail', socket, '--proxy-socket', socket],
    [...args, '--mesh', socket, '--proxy-socket', socket],
    ...['entry', socket + '-wal', socket + '.116-lock'].map(path => [...args, '--proxy-socket', path]),
    ...['--batch-read', '--proxy-socket', '--mail-mode', '--metrics'].map(name =>
      [...valid, name, valid[valid.indexOf(name) + 1]]),
  ]) assert.throws(() => parseOptions(bad), { message: 'INVALID_OPTIONS' });
});

test('batch opt-in survives a restart and metrics only emit aggregate counters', async t => {
  const { root, args } = setup(t);
  // Reserve the peer locally, with no backend. This test only needs a paired local read.
  const peer = await openRelay(t);
  const base = [...args, '--peer', peer.url];
  const key = { owner: createOwner().owner, id: randomUUID() };
  const keyword = randomUUID();
  const legacy = await launch(root, base);
  try {
    assert.ok(!Object.hasOwn(await legacy.call('/'), 'batchRead'));
    await legacy.call('/v1/read', { keys: [key] }, {}, 400);
  } finally {
    assert.ok(await legacy.stop() === '');
  }
  const enabled = await launch(root, [...base, '--batch-read', 'on', '--metrics', 'aggregate']);
  let err;
  try {
    assert.deepEqual((await enabled.call('/')).batchRead, { version: 1, max: 5 });
    const reply = await enabled.call('/v1/read', { keys: [key] });
    assert.ok(reply.scope === 'local' && reply.items.length === 1);
    const [item] = reply.items;
    assert.ok(item.id === key.id && item.owner === key.owner && item.status === 'missing' && item.record === null);
    await enabled.call('/v1/search', { terms: [keyword] });
    await enabled.call('/metrics', undefined, {}, 404);
  } finally {
    err = await enabled.stop();
  }
  for (const token of [key.owner, key.id, keyword, '127.0.0.1', 'ew1:', '/metrics']) {
    assert.ok(!err.includes(token));
  }
  let row;
  try { row = JSON.parse(err); } catch { assert.fail('expected one aggregate on close'); }
  assert.ok(row.event === 'gateway_metrics' && row.requests === 4 && row.rejected === 1);
  assert.ok(row.operations.readBatch.ok === 1 && row.operations.search.ok === 1);
});

test('only the Unix listener requires a single internal source on a valid mail action', async t => {
  const { root, args, socket } = setup(t);
  const base = [...args, '--mail', join(root, 'box')];
  const status = { action: 'status', box: createOwner().owner, mid: mailId(), digest: hashMail({}) };
  const name = 'X-EnvoyWork-Source';
  const duplicate = { [name]: ['127.0.0.2', '127.0.0.3'] };
  const tcp = await launch(root, base);
  try {
    const reply = await tcp.call('/v5/mail', status, duplicate);
    assert.equal(reply.body.result.state, 'missing');
  } finally {
    assert.ok(await tcp.stop() === '');
  }
  const proxy = await launch(root, [...base, '--mail-mode', 'existing', '--proxy-socket', socket]);
  try {
    for (const headers of [{}, duplicate, { [name]: '127.0.0.2', 'X-Forwarded-For': '127.0.0.3' }]) {
      await proxy.call('/v5/mail', status, headers, 400);
    }
    const reply = await proxy.call('/v5/mail', status, { [name]: '127.0.0.2' });
    assert.equal(reply.body.result.state, 'missing');
  } finally {
    assert.ok(await proxy.stop() === '');
  }
});
