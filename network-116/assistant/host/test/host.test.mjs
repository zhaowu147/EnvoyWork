import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createOwner, verifyPost } from '../../../core/index.mjs';
import { openHost } from '../index.mjs';

const node = 'https://a.example';
const other = 'https://b.example';
const id = 'kyoto';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ew116-host-'));
  const path = join(dir, 'local #1?住所.sqlite');
  const handles = [];
  t.after(() => {
    for (const host of handles) host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(create = false) {
    const host = openHost({ path, create });
    handles.push(host);
    return host;
  }
  return { dir, path, open };
}

function publish(owner) {
  return {
    action: 'publish', owner, id, version: 1, text: '在京都经营过民宿，中日双语',
    keywords: ['民泊運営'], audience: 'public', expiresAt: null, contact: false,
  };
}

function fails(fn, code = 'UNAVAILABLE') {
  assert.throws(fn, error => error.code === code && error.message === code && !error.cause);
}

test('explicit new space, lazy creation, independent handles and exact signed readback', t => {
  const { path, open } = fixture(t);
  fails(() => openHost({ path }), 'HOST_MISSING');
  assert.ok(!existsSync(path));
  const first = open(true);
  assert.deepEqual(first.identity(), { state: 'new' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  fails(() => first.sign({}), 'NO_OWNER');
  fails(() => open(true), 'HOST_EXISTS');
  first.close();
  first.close();
  fails(() => first.identity(), 'CLOSED');
  fails(() => first.ensureOwner(), 'CLOSED');

  const a = open();
  const b = open();
  assert.equal(a.identity().state, 'new');
  const owner = a.ensureOwner();
  assert.deepEqual(b.identity(), { state: 'ready', owner });
  assert.equal(b.ensureOwner(), owner);
  const body = publish(owner);
  const record = b.sign(body);
  assert.deepEqual(Object.keys(record).sort(), ['body', 'signature']);
  assert.equal(JSON.stringify(b), '{}');
  body.keywords[0] = 'changed';
  assert.deepEqual(verifyPost(record), publish(owner));
  a.put(node, id, 0, { status: 'pending', record });
  a.close();
  b.close();
  const next = open();
  assert.equal(next.ensureOwner(), owner);
  const saved = next.get(node, id);
  assert.deepEqual(saved.value.record, record);
  assert.deepEqual(verifyPost(saved.value.record), publish(owner));
  const withdraw = { action: 'withdraw', owner, id, version: 2 };
  assert.deepEqual(verifyPost(next.sign(withdraw)), withdraw);
});

test('signing rejects another owner, expired, private, contact and extra fields', t => {
  const host = fixture(t).open(true);
  const body = publish(host.ensureOwner());
  for (const override of [
    { owner: createOwner().owner }, { expiresAt: 1 }, { contact: true },
    { audience: 'limited' }, { privateKey: 'synthetic' }, { version: 0 },
  ]) {
    fails(() => host.sign({ ...body, ...override }), 'INVALID_RECORD');
  }
  assert.equal(host.ensureOwner(), body.owner);
});

test('records are isolated by canonical origin, detached and conditionally updated', t => {
  const { open } = fixture(t);
  const a = open(true);
  const b = open();
  assert.equal(a.get(node, id), null);
  const value = { pending: { text: 'local only' } };
  const saved = a.put(node, id, 0, value);
  value.pending.text = 'changed';
  saved.value.pending.text = 'changed again';
  assert.deepEqual(b.get(node, id), { revision: 1, value: { pending: { text: 'local only' } } });
  assert.deepEqual(b.list(other), []);
  assert.equal(b.get(other, id), null);
  fails(() => b.put(other, id, 1, {}), 'CONFLICT');
  b.put(other, id, 0, { status: 'different' });
  fails(() => a.put(node, id, 0, {}), 'CONFLICT');
  assert.equal(a.put(node, id, 1, { sent: true }).revision, 2);
  fails(() => b.put(node, id, 1, {}), 'CONFLICT');
  assert.deepEqual(b.list(node), [{ id, revision: 2, value: { sent: true } }]);
  assert.deepEqual(a.get(other, id).value, { status: 'different' });
  for (const origin of ['http://127.0.0.1:19000', 'http://localhost', 'http://[::1]:8080']) {
    assert.equal(a.get(origin, id), null);
  }
  for (const bad of ['https://a.example/', 'http://a.example', 'https://user@a.example', 'null']) {
    fails(() => a.list(bad), 'INVALID_INPUT');
  }
  fails(() => a.get(node, 'invalid id'), 'INVALID_INPUT');
});

test('values are ordinary JSON with bounded depth, bytes, and no invoked getters', t => {
  const host = fixture(t).open(true);
  let invoked = false;
  const trap = { get field() { invoked = true; return 1; } };
  for (const bad of [null, 1, [], trap, { n: NaN }, { n: 1n }, { list: Array(2) },
    { n: undefined }, { n: new Date() }, { toJSON() { invoked = true; } }]) {
    fails(() => host.put(node, id, 0, bad), 'INVALID_INPUT');
  }
  assert.ok(!invoked);
  const cycle = {};
  cycle.self = cycle;
  fails(() => host.put(node, id, 0, cycle), 'CAPACITY');
  fails(() => host.put(node, id, 0, { s: '本'.repeat(44_000) }), 'CAPACITY');
  assert.equal(host.get(node, id), null);
});

test('full local journal refuses new writes but preserves and updates pending records', t => {
  const { path, open } = fixture(t);
  const host = open(true);
  const value = { s: 'x'.repeat(128 * 1024 - 8) };
  assert.equal(Buffer.byteLength(JSON.stringify(value)), 128 * 1024);
  fails(() => host.put(node, id, 0, { s: value.s + 'x' }), 'CAPACITY');
  for (let i = 0; i < 128; i++) host.put(node, 'entry-' + i, 0, value);
  fails(() => host.put(other, id, 0, {}), 'CAPACITY');
  assert.equal(host.list(node).length, 128);
  assert.equal(host.put(node, 'entry-0', 1, { status: 'withdrawn' }).revision, 2);
  assert.ok(statSync(path).size <= 32 * 1024 * 1024);
  host.close();
  const next = open();
  assert.equal(next.get(node, 'entry-127').value.s.length, value.s.length);
  assert.equal(next.get(node, 'entry-0').value.status, 'withdrawn');
});

test('two processes share one original owner and only one succeeds at initial CAS', async t => {
  const { path, open } = fixture(t);
  open(true).close();
  const script = `
    import { createHash } from 'node:crypto';
    const { openHost } = await import(process.argv[1]);
    const host = openHost({ path: process.argv[2] });
    const owner = host.ensureOwner();
    const tag = createHash('sha256').update(owner).digest('hex');
    let result = 'won';
    try { host.put('https://a.example', 'kyoto', 0, { pending: true }); }
    catch (error) { result = error.code; }
    process.stdout.write(JSON.stringify({ tag, result }));
    // The winning process ends without an explicit close after durable put().
    if (result !== 'won') host.close();
  `;
  const run = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', script, new URL('../index.mjs', import.meta.url).href, path,
    ], { timeout: 8_000, maxBuffer: 8192 });
    return JSON.parse(stdout);
  };
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(x => x.result).sort(), ['CONFLICT', 'won']);
  const next = open();
  const tag = createHash('sha256').update(next.ensureOwner()).digest('hex');
  assert.ok(results.every(result => result.tag === tag));
  assert.deepEqual(next.get(node, id), { revision: 1, value: { pending: true } });
});

test('missing, empty, foreign or damaged file is never initialized by reopening', t => {
  const { path, open } = fixture(t);
  for (const content of ['', 'not this application']) {
    writeFileSync(path, content, { mode: 0o600 });
    fails(() => open());
    fails(() => open(true), 'HOST_EXISTS');
    assert.equal(readFileSync(path, 'utf8'), content);
    unlinkSync(path);
  }
  writeFileSync(path, '', { mode: 0o600 });
  const foreign = new DatabaseSync(path);
  foreign.exec('CREATE TABLE unrelated(id INTEGER)');
  foreign.close();
  const original = readFileSync(path);
  fails(() => open());
  assert.ok(original.equals(readFileSync(path)));
  unlinkSync(path);
  const host = open(true);
  host.ensureOwner();
  renameSync(path, path + '.saved');
  fails(() => host.ensureOwner());
  fails(() => open(), 'HOST_MISSING');
  assert.ok(!existsSync(path));
});

test('creation requires an explicit own boolean and no unsafe parent alias', t => {
  const { dir, path } = fixture(t);
  const inherited = Object.assign(Object.create({ create: true }), { path });
  fails(() => openHost(inherited), 'HOST_MISSING');
  fails(() => openHost({ path, create: 'true' }), 'INVALID_INPUT');
  fails(() => openHost({ path, get create() { return true; } }), 'INVALID_INPUT');
  const privateDir = join(dir, 'dedicated');
  mkdirSync(privateDir, { mode: 0o700 });
  const alias = join(dir, 'alias');
  symlinkSync(privateDir, alias);
  fails(() => openHost({ path: join(alias, 'sample.sqlite'), create: true }));
  assert.ok(!existsSync(join(privateDir, 'sample.sqlite')) && !existsSync(path));
});

test('an open handle never replaces a known identity after state loss', t => {
  const { open, path } = fixture(t);
  const a = open(true);
  const owner = a.ensureOwner();
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE identity SET state='new',owner=NULL");
    fails(() => a.identity());
    fails(() => a.ensureOwner());
    fails(() => a.sign(publish(owner)));
    fails(() => open());
    assert.equal(db.prepare('SELECT state FROM identity').get().state, 'new');
  } finally {
    db.close();
  }
});

test('uncertain identity, invalid record or modified schema blocks reuse', t => {
  for (const sql of [
    'DELETE FROM identity',
    "UPDATE identity SET owner='unknown'",
    'DELETE FROM signer',
    'UPDATE signer SET secret=zeroblob(48)',
    "UPDATE operations SET payload='{}'",
    'DELETE FROM operations',
    'CREATE TABLE unknown(extra TEXT)',
  ]) {
    const { open, path } = fixture(t);
    const a = open(true);
    a.ensureOwner();
    a.put(node, id, 0, { status: 'pending' });
    a.close();
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
    fails(() => open());
    fails(() => open(true), 'HOST_EXISTS');
  }
});

test('private parent, file, sidecar and inode boundaries fail closed', t => {
  const { dir, open, path } = fixture(t);
  chmodSync(dir, 0o755);
  fails(() => open(true));
  chmodSync(dir, 0o700);
  mkdirSync(path + '-wal', { mode: 0o700 });
  fails(() => open(true));
  rmSync(path + '-wal', { recursive: true });
  const host = open(true);
  const hard = join(dir, 'alias');
  linkSync(path, hard);
  fails(() => host.identity());
  unlinkSync(hard);
  symlinkSync(path, hard);
  fails(() => openHost({ path: hard }));
  chmodSync(path, 0o644);
  fails(() => host.ensureOwner());
  fails(() => open());
  chmodSync(path, 0o600);
  assert.equal(host.identity().state, 'new');
});

test('busy writer leaves signed pending operation and owner unchanged', t => {
  const { open, path } = fixture(t);
  const host = open(true);
  const owner = host.ensureOwner();
  const pending = host.put(node, id, 0, { record: host.sign(publish(owner)) });
  const conflict = new DatabaseSync(path);
  try {
    conflict.exec('BEGIN IMMEDIATE');
    fails(() => host.put(node, id, 1, { lost: true }));
  } finally {
    conflict.close();
  }
  assert.deepEqual(host.get(node, id), pending);
  assert.equal(host.identity().owner, owner);
  assert.equal(host.put(node, id, 1, { done: true }).revision, 2);
});
