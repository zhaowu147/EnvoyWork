import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, renameSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openHost } from '../../host/index.mjs';
import { openPostbox } from '../index.mjs';
import { fixture } from './helpers.mjs';

function refuses(call, code = 'UNAVAILABLE') {
  assert.throws(call, err => err.code === code && err.message === code && !err.cause);
}

test('dedicated storage rejects loss, foreign host and other formats without replacing existing data', t => {
  const { dir, user, channels } = fixture(t);
  const a = user('one');
  const b = user('two');
  const open = (path, host = a.host, create = false) => openPostbox({ path, host, create, channels });
  const missing = join(dir, 'missing');
  refuses(() => open(missing));
  assert.equal(existsSync(missing), false);
  refuses(() => open(a.path, a.host, true));
  refuses(() => open(a.path, b.host));
  refuses(() => open(a.hostPath));
  refuses(() => openHost({ path: a.path }));
  assert.equal(statSync(a.path).mode & 0o777, 0o600);
  assert.equal(a.office.route(), null);
  assert.equal(a.office.get('new'), null);
  a.office.close();
  a.office.close();
  refuses(() => a.office.list());
  unlinkSync(a.path);
  refuses(() => a.reopen());
  assert.ok(!existsSync(a.path));
});

test('unsafe permissions, hard links, aliases and an exchanged live file fail closed', t => {
  const { dir, user, channels } = fixture(t);
  const a = user('a');
  const alias = join(dir, 'alias');
  chmodSync(a.path, 0o644);
  refuses(() => a.office.list());
  chmodSync(a.path, 0o600);
  linkSync(a.path, alias);
  refuses(() => a.office.get('a'));
  unlinkSync(alias);
  symlinkSync(a.path, alias);
  refuses(() => openPostbox({ path: alias, host: a.host, channels }));
  unlinkSync(alias);
  renameSync(a.path, alias);
  refuses(() => a.office.put('a', 0, {}));
  renameSync(alias, a.path);
  assert.equal(a.office.get('a'), null);
});

test('two live handles use exact revisions and independent ordinary JSON snapshots after reopen', t => {
  const person = fixture(t).user('owner');
  const a = person.office;
  const b = person.another();
  const original = { data: [{ n: 1 }] };
  const result = a.put('a_1-', 0, original);
  result.value.data[0].n++;
  original.data.length = 0;
  const row = b.get('a_1-');
  assert.equal(row.value.data[0].n, 1);
  assert.equal(row.revision, 1);
  refuses(() => b.put('a_1-', 0, {}), 'CONFLICT');
  assert.equal(a.put('a_1-', 1, { updated: true }).revision, 2);
  refuses(() => b.put('a_1-', row.revision, {}), 'CONFLICT');
  assert.deepEqual(person.reopen().list(), [{ id: 'a_1-', revision: 2, value: { updated: true } }]);
});

test('one MiB and 128 rows are supported; overflow keeps updates and prior data usable', t => {
  const person = fixture(t).user('size');
  const a = person.office;
  const data = 'x'.repeat(1024 * 1024 - 8);
  assert.equal(Buffer.byteLength(JSON.stringify({ x: data })), 1024 * 1024);
  a.put('first', 0, { x: data });
  refuses(() => a.put('first', 1, { x: data + 'x' }), 'CAPACITY');
  for (let i = 1; i < 128; i++) a.put('i' + i, 0, { i });
  refuses(() => a.put('overflow', 0, {}), 'CAPACITY');
  assert.equal(a.get('first').value.x.length, data.length);
  assert.equal(a.put('first', 1, { x: true }).revision, 2);
  assert.equal(person.reopen().list().length, 128);
});

test('invalid values, keys and accessors fail before persist, while corruption prevents recovery', t => {
  const p = fixture(t).user('strict');
  const box = p.office;
  for (const id of [1, '', 'a'.repeat(81), 'id/other', 'a\0']) {
    refuses(() => box.get(id), 'INVALID_INPUT');
  }
  let read = false;
  for (const value of [
    null, [], { x: Infinity }, { y: new Date() }, { a: undefined },
    { get x() { read = true; return 1; } }, new Proxy({}, {}),
  ]) refuses(() => box.put('a', 0, value), 'INVALID_INPUT');
  assert.equal(read, false);
  assert.deepEqual(box.list(), []);
  box.put('a', 0, { n: 0 });
  const other = new DatabaseSync(p.path);
  try {
    other.exec("UPDATE records SET payload='{}'");
  } finally {
    other.close();
  }
  refuses(() => box.get('a'));
  refuses(() => p.reopen());
});

test('a corrupted private key or local grant cannot quietly regenerate a mailbox', async t => {
  const { user, until } = fixture(t);
  for (const [i, sql] of [
    'UPDATE identity SET opener=zeroblob(48)',
    'UPDATE identity SET signer=zeroblob(48)',
    "UPDATE leases SET payload='{}'",
  ].entries()) {
    const p = user('case-' + i);
    await p.office.reserve(until);
    p.office.close();
    const writer = new DatabaseSync(p.path);
    try { writer.exec(sql); } finally { writer.close(); }
    refuses(() => p.reopen());
  }
});
