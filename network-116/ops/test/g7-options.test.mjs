import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { parseOptions } from '../run.mjs';

const base = ['--db', 'posts', '--origin', 'http://127.0.0.1:31001'];
const mesh = [...base, '--mesh', 'mesh'];
// Both fixed-width identifiers can begin with two dashes.
const pin = {
  node: 'http://127.0.0.1:31003',
  pair: '--' + 'A'.repeat(41),
  stamp: '--' + 'A'.repeat(20),
  key: createOwner().owner,
};
const fields = { db: './display', ...pin };
const flags = (values = fields) => Object.entries(values).flatMap(([name, value]) => [
  '--display-' + name, value,
]);

function reject(args) {
  assert.throws(() => parseOptions(args), /^Error: INVALID_OPTIONS$/);
}

test('G7 display is opt-in on mesh and independent of pairing', () => {
  assert.equal(parseOptions(mesh).display, undefined);
  for (const mode of [[], ['--store-mode', 'existing']]) {
    const options = parseOptions([...mesh, ...flags(), ...mode]);
    assert.deepEqual(options.display, { path: resolve('display'), pin });
  }
});

test('G7 requires mesh and exactly one complete canonical display binding', () => {
  reject([...base, ...flags()]);
  for (const name of Object.keys(fields)) {
    const partial = { ...fields };
    delete partial[name];
    reject([...mesh, ...flags(partial)]);
    reject([...mesh, ...flags(), ...flags({ [name]: fields[name] })]);
  }
  for (const invalid of [
    { node: pin.node + '/' }, { node: pin.node + '/path' },
    { key: pin.key.slice(4) }, { key: pin.key + '=' },
    { db: ':memory:' }, { db: 'file:display' },
  ]) reject([...mesh, ...flags({ ...fields, ...invalid })]);
  for (const name of ['pair', 'stamp']) {
    const value = pin[name];
    for (const bad of [value.slice(1), value + '=', value.slice(0, -1) + 'B', '+' + value.slice(1)]) {
      reject([...mesh, ...flags({ ...fields, [name]: bad })]);
    }
  }
});

test('G7 display path excludes other stores, proxy socket and SQLite companions', () => {
  const args = [...mesh, '--mail', 'mail', '--proxy-socket', resolve('socket')];
  assert.equal(parseOptions([...args, ...flags()]).display.path, resolve('display'));
  for (const db of [
    './posts', 'dir/../mesh', resolve('mail'), './socket',
    'display-wal', 'display-shm', 'display-journal', 'display.116-lock',
  ]) reject([...args, ...flags({ ...fields, db })]);
});
