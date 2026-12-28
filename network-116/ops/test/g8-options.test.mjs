import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { parseOptions } from '../run.mjs';

const base = ['--db', 'posts', '--origin', 'http://127.0.0.1:31001'];
const mesh = [...base, '--mesh', 'mesh'];
const groups = Array.from({ length: 9 }, (_, i) => ({
  mode: i % 2 ? 'existing' : 'create',
  db: './display-' + i,
  node: 'http://127.0.0.1:' + (31010 + i),
  pair: '--' + String(i) + 'A'.repeat(40),
  stamp: '--' + String(i) + 'A'.repeat(19),
  key: createOwner().owner,
}));

function flags({ mode, db, node, pair, stamp, key }) {
  return ['--display-group', mode, db, node, pair, stamp, key];
}

function reject(args) {
  assert.throws(() => parseOptions(args), /^Error: INVALID_OPTIONS$/);
}

test('G8 preserves group order and explicit modes independently of store mode', () => {
  const off = parseOptions(mesh);
  assert.equal(off.display, undefined);
  assert.equal(off.displayGroups, undefined);
  for (let count = 1; count <= 8; count++) {
    const chosen = groups.slice(0, count).reverse();
    for (const store of [[], ['--store-mode', 'existing']]) {
      const result = parseOptions([
        ...flags(chosen[0]), ...mesh, ...chosen.slice(1).flatMap(flags), ...store,
      ]);
      assert.equal(result.display, undefined);
      assert.deepEqual(result.displayGroups, chosen.map(({ mode, db, ...pin }) => ({
        mode, path: resolve(db), pin,
      })));
    }
  }
  reject([...mesh, ...groups.flatMap(flags)]);
});

test('G8 requires mesh, origin and exactly six canonical values per group', () => {
  const args = flags(groups[0]);
  reject([...base, ...args]);
  reject(['--db', 'posts', '--mesh', 'mesh', ...args]);
  reject([...mesh, ...args, 'extra']);
  for (let i = 1; i < args.length; i++) {
    reject([...mesh, ...args.toSpliced(i, 1)]);
    reject([...args.toSpliced(i, 1), ...mesh]);
  }
  for (const invalid of [
    { mode: 'auto' }, { mode: 'create ' }, { db: ':memory:' }, { db: 'file:db' },
    { node: groups[0].node + '/' }, { pair: 'A'.repeat(42) + 'B' },
    { stamp: 'A'.repeat(21) + 'B' }, { key: groups[0].key.slice(4) },
  ]) reject([...mesh, ...flags({ ...groups[0], ...invalid })]);
});

test('G8 rejects repeated bindings, aliases, companions and proxy collisions', () => {
  const args = [...mesh, '--mail', 'mail', '--proxy-socket', resolve('socket'), ...flags(groups[0])];
  const [first, second] = groups;
  assert.equal(parseOptions([...args, ...flags(second)]).displayGroups.length, 2);
  for (const field of ['node', 'pair']) {
    reject([...args, ...flags({ ...second, [field]: first[field] })]);
  }
  for (const db of [
    './posts', 'dir/../mesh', resolve('mail'), 'socket', resolve(first.db),
    first.db + '-wal', first.db + '-shm', first.db + '-journal', first.db + '.116-lock',
  ]) reject([...args, ...flags({ ...second, db })]);
});

test('G7 flags remain standalone and cannot mix with G8 in either order', () => {
  const { db, node, pair, stamp, key } = groups[1];
  const pin = { node, pair, stamp, key };
  const legacy = Object.entries({ db, ...pin }).flatMap(([name, value]) => [
    '--display-' + name, value,
  ]);
  const result = parseOptions([...mesh, ...legacy]);
  assert.deepEqual(result.display, { path: resolve(db), pin });
  assert.equal(result.displayGroups, undefined);
  reject([...mesh, ...legacy, ...flags(groups[0])]);
  reject([...mesh, ...flags(groups[0]), ...legacy]);
});
