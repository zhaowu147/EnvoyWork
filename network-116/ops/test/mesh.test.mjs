import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { isolatedRuntime } from '../../test/runtime.mjs';
import { exchange } from '../../test/clients.mjs';
import { parseOptions } from '../run.mjs';

const origin = 'http://127.0.0.1:12000';
const base = ['--db', 'd', '--origin', origin];
const enabled = [...base, '--mesh', 'm'];
const nodes = Array.from({ length: 9 }, (_, i) => 'http://127.0.0.1:' + (12001 + i));
const neighbors = list => list.flatMap(node => ['--neighbor', node]);

test('mesh requires explicit opt-in and keeps up to eight distinct neighbors in order', () => {
  const plain = parseOptions(base);
  assert.ok(!('mesh' in plain) && !('neighbors' in plain));
  assert.deepEqual(parseOptions(enabled), { ...plain, mesh: resolve('m'), neighbors: [] });
  const eight = nodes.slice(0, 8).reverse();
  const args = [...enabled, '--peer', eight[0], ...neighbors([...eight, eight[2]])];
  assert.deepEqual(parseOptions(args).neighbors, eight);

  const invalid = [
    ['--db', 'd', '--mesh', 'm'],
    [...base, '--neighbor', nodes[0]],
    [...enabled, '--mesh', 'other'],
    [...enabled, ...neighbors(nodes)],
    ['--db', 'd', '--origin', origin + '/', '--mesh', 'm'],
    ...[origin, nodes[0] + '/', nodes[0] + '?q=1'].map(node => [...enabled, '--neighbor', node]),
    ...['./d', 'sub/../mail', 'd-wal', 'mail-shm', 'm-journal', 'm.116-lock', ':memory:']
      .map(file => [...base, '--mail', 'mail', '--mesh', file]),
  ];
  for (const args of invalid) assert.throws(() => parseOptions(args), { message: 'INVALID_OPTIONS' });
});

function manifest(server) {
  return exchange(server.url, '/.well-known/envoywork.json');
}

test('isolated server keeps mesh identity, locks and database roles separate across restarts', async t => {
  const kit = await isolatedRuntime(t);
  const [db, mail, mesh, spare] = ['posts', 'mail', 'mesh', 'spare'].map(name => join(kit.state, name));
  const options = index => ['--origin', origin, '--mesh', index];
  const extra = [...options(mesh), '--mail', mail];
  const server = await kit.start(t, db, ...extra);
  const first = (await manifest(server)).mesh.card.body;
  assert.deepEqual(first.neighbors, []);
  assert.equal(first.peer, null);
  for (const path of [db, mail, mesh]) kit.rejectStart(path);
  kit.rejectStart(spare, { extra: options(mesh) });
  await server.stop();

  // Check each role independently so one bad file cannot mask another.
  kit.rejectStart(mesh);
  kit.rejectStart(db, { extra: ['--mail', mesh] });
  kit.rejectStart(spare, { extra: options(db) });
  kit.rejectStart(spare, { extra: options(mail) });

  const legacy = await kit.start(t, db, '--mail', mail);
  assert.ok(!('mesh' in await manifest(legacy)));
  for (const path of ['/v6/changes', '/v6/search']) {
    const response = await exchange(legacy.url, path, { input: {}, status: 404 });
    assert.equal(response.error, 'UNSUPPORTED');
  }
  await legacy.stop();

  const reopened = await kit.start(t, db, ...extra);
  const next = (await manifest(reopened)).mesh.card.body;
  assert.ok(first.key && first.key === next.key);
  assert.ok(first.epoch && next.epoch && first.epoch !== next.epoch);
  await reopened.stop('SIGINT');
});
