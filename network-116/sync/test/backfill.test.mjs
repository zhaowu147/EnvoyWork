import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { parseWitnessRequest } from '../../core/witness.mjs';

const script = fileURLToPath(new URL('../backfill.mjs', import.meta.url));
const token = () => randomBytes(16).toString('base64url');

async function listen(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = handler(req.url, JSON.parse(Buffer.concat(chunks)));
    if (reply === undefined) return;
    res.writeHead(reply ? 200 : 429, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply ?? { error: 'CAPACITY' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew-backfill-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cursor = join(root, 'progress');
  const f = { root, cursor, stamp: token(), epoch: token(), requests: [], checks: [], times: [] };
  const a = await listen(t, (path, input) => {
    assert.ok(path === '/v3/changes' && input.lane === 'state' && input.limit === 8);
    assert.deepEqual(Object.keys(input).sort(), ['after', 'lane', 'limit']);
    f.requests.push(input.after);
    f.onPull?.();
    const page = f.pages.get(input.after);
    if (!page) return null;
    return { epoch: f.epoch, lane: 'state', ...page };
  });
  const b = 'http://127.0.0.1:1';
  const pair = pairId(a, b);
  const witness = await listen(t, (path, input) => {
    assert.ok(path === '/v7/refresh');
    const { nonce, stamp, id } = parseWitnessRequest(path, input);
    assert.ok(input.pair === pair && stamp === f.stamp);
    f.checks.push(id);
    f.times.push(performance.now());
    if (f.reject) return null;
    if (f.hold && id === 'last') {
      f.hold.resolve();
      return;
    }
    return { nonce, stamp, head: f.results.get(id) ?? null };
  });
  const { owner, privateKey } = createOwner();
  f.publish = (id, fields = {}) => signPost({
    action: 'publish', owner, id, pair, version: 1, text: 'synthetic', audience: 'public',
    contact: false, keywords: [], expiresAt: null, ...fields,
  }, privateKey);
  const record = f.publish('first');
  const later = f.publish('later');
  const last = f.publish('last');
  f.pages = new Map([
    [0, { next: 3, more: true, items: [
      { record },
      { expired: toHead(f.publish('expired', { expiresAt: 1 })) },
      { conflict: [toHead(f.publish('conflict')), toHead(f.publish('conflict', { text: 'different' }))] },
    ] }],
    [3, { next: 5, more: false, items: [{ record: later }, { record: last }] }],
    [5, { next: 5, more: false, items: [] }],
  ]);
  f.results = new Map([record, later, last].map(value => [value.body.id, toHead(value)]));
  f.args = (updates, extra = []) => {
    const options = { a, b, witness, 'witness-stamp': f.stamp, cursor, ...updates };
    const args = Object.entries(options).flatMap(([key, value]) =>
      key === 'witness-stamp' && f.equals ? ['--' + key + '=' + value] : ['--' + key, value]);
    return [
      '--permission', '--allow-fs-read=' + realpathSync(join(import.meta.dirname, '../..')),
      '--allow-fs-read=' + root, '--allow-fs-write=' + root, script, ...args, ...extra,
    ];
  };
  f.run = (updates = {}, extra = []) => {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, f.args(updates, extra), { cwd: root, env: {}, timeout: 5000 },
        (error, stdout, stderr) => {
          try {
            assert.ok(!stderr && stdout.length < 200 && !stdout.includes(owner) && !stdout.includes(f.stamp));
            const report = JSON.parse(stdout);
            assert.equal(error?.code ?? 0, report.status === 'paused' ? 1 : 0);
            resolve(report);
          } catch {
            reject(new Error('unexpected command output'));
          }
        });
    });
  };
  return f;
}

test('backfill stops at the page limit, never crosses an unconfirmed page and rechecks on resume', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(), { status: 'more', pages: 1, verified: 1, expired: 1, conflicts: 1 });
  assert.equal(statSync(f.cursor).mode & 0o777, 0o600);
  const first = readFileSync(f.cursor, 'utf8');
  assert.equal(JSON.parse(first).after, 3);
  const correct = f.results.get('last');
  f.results.set('last', toHead(f.publish('last', { version: 2 })));
  const failed = await f.run();
  assert.equal(failed.status, 'paused');
  assert.equal(failed.verified, 1);
  assert.ok(readFileSync(f.cursor, 'utf8') === first);
  f.results.set('last', correct);
  assert.deepEqual(await f.run(), { status: 'atTip', pages: 1, verified: 2, expired: 0, conflicts: 0 });
  assert.equal(JSON.parse(readFileSync(f.cursor)).after, 5);
  assert.equal((await f.run()).verified, 0);
  assert.deepEqual(f.requests, [0, 3, 3, 5]);
  assert.deepEqual(f.checks, ['first', 'later', 'last', 'later', 'last']);
  assert.ok(f.times[2] - f.times[1] >= 190 && f.times[4] - f.times[3] >= 190);
});

test('witness rejection, invalid evidence and a changed epoch cannot advance or redirect the cursor', async t => {
  const f = await fixture(t);
  f.reject = true;
  assert.equal((await f.run({ pages: '2' })).reason, 'refresh');
  const initial = readFileSync(f.cursor, 'utf8');
  assert.equal(JSON.parse(initial).after, 0);
  f.reject = false;
  const record = f.pages.get(0).items[0].record;
  record.signature = f.publish('unrelated').signature;
  assert.equal((await f.run()).reason, 'evidence');
  f.epoch = token();
  assert.equal((await f.run()).reason, 'cursor');
  assert.equal((await f.run({ 'witness-stamp': token() })).reason, 'cursor');
  assert.equal((await f.run({ b: 'http://127.0.0.1:2' })).reason, 'cursor');
  assert.deepEqual(f.requests, [0, 0, 0]);
  assert.equal(f.checks.length, 1);
  assert.ok(readFileSync(f.cursor, 'utf8') === initial);
  writeFileSync(f.cursor, JSON.stringify({ ...JSON.parse(initial), after: 3 }));
  assert.equal((await f.run()).reason, 'cursor');
  assert.equal(f.requests.length, 3);
});

test('unsafe cursor files and invalid options fail before any request', async t => {
  const f = await fixture(t);
  for (const pages of ['0', '9', '1.1', '02']) assert.equal((await f.run({ pages })).reason, 'options');
  assert.equal((await f.run({}, ['--cursor', f.cursor])).reason, 'options');
  writeFileSync(f.cursor, 'unrelated', { mode: 0o600 });
  assert.equal((await f.run()).reason, 'cursor');
  symlinkSync(f.cursor, f.cursor + '.link');
  assert.equal((await f.run({ cursor: f.cursor + '.link' })).reason, 'cursor');
  assert.equal(readFileSync(f.cursor, 'utf8'), 'unrelated');
  assert.equal(f.requests.length + f.checks.length, 0);
});

test('both stamp argument forms accept leading single and double hyphens', async t => {
  const f = await fixture(t);
  for (const prefix of ['-', '--']) {
    f.stamp = prefix.padEnd(22, 'A');
    for (const equals of [true, false]) {
      f.equals = equals;
      const report = await f.run({ cursor: f.cursor + prefix + equals });
      assert.equal(report.verified, 1);
      assert.equal(report.status, 'more');
    }
  }
});

test('initial creation cannot replace a file that appeared during the first request', async t => {
  const f = await fixture(t);
  f.onPull = () => writeFileSync(f.cursor, 'other', { mode: 0o600, flag: 'wx' });
  assert.equal((await f.run()).reason, 'cursor');
  assert.equal(readFileSync(f.cursor, 'utf8'), 'other');
  assert.equal(f.checks.length, 0);
});

test('restoring an earlier complete cursor rechecks later items, torn progress is refused', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'more');
  const previous = readFileSync(f.cursor);
  assert.equal((await f.run()).verified, 2);
  writeFileSync(f.cursor, previous);
  assert.equal((await f.run()).verified, 2);
  assert.deepEqual(f.requests, [0, 3, 3]);
  writeFileSync(f.cursor, previous.subarray(0, 12));
  assert.equal((await f.run()).reason, 'cursor');
  assert.equal(f.requests.length, 3);
});

test('terminating the worker in page two preserves only page one and replays the interrupted page', async t => {
  const f = await fixture(t);
  f.hold = Promise.withResolvers();
  const child = spawn(process.execPath, f.args({ pages: '2' }), {
    cwd: f.root, env: {}, stdio: 'ignore', timeout: 5000,
  });
  const closed = once(child, 'close');
  try {
    await Promise.race([f.hold.promise, closed.then(() => assert.fail('worker stopped before interruption'))]);
    assert.ok(child.kill('SIGTERM'));
    assert.equal((await closed)[1], 'SIGTERM');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  assert.equal(JSON.parse(readFileSync(f.cursor)).after, 3);
  f.hold = null;
  assert.equal((await f.run()).status, 'atTip');
  assert.deepEqual(f.requests, [0, 3, 3]);
  assert.deepEqual(f.checks, ['first', 'later', 'last', 'later', 'last']);
});
