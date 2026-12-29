import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { generateIdentity, sign } from '../../protocol/client.mjs';
import { create, send, submit } from './local.mjs';

const script = fileURLToPath(new URL('../../server.mjs', import.meta.url));

function launch(dir, mode, reviewer, port, extra = []) {
  const args = [script, '--dir', dir, '--mode', mode, '--reviewer', reviewer, '--port', String(port), ...extra];
  const processHandle = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = once(processHandle, 'close');
  let output = '';
  let diagnostics = '';
  processHandle.stdout.on('data', chunk => { output += chunk; });
  processHandle.stderr.on('data', chunk => { diagnostics += chunk; });
  async function ready() {
    while (!output.includes('\n')) {
      const result = await Promise.race([once(processHandle.stdout, 'data'), ended.then(() => null)]);
      assert.ok(result, 'server exited before readiness');
    }
    const info = JSON.parse(output);
    assert.deepEqual(Object.keys(info).sort(), ['origin', 'provider']);
    assert.match(info.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(info.provider, /^[0-9a-f]{32}$/);
    return info;
  }
  function stop() {
    if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill('SIGTERM');
    return ended;
  }
  function checkOutput(failure = false) {
    assert.ok(!diagnostics.includes(dir) && !diagnostics.includes(reviewer));
    if (failure) {
      assert.equal(output, '');
      assert.match(diagnostics, /"ok":false,"error":"[A-Z_]+"/);
    } else {
      assert.equal(output.trim().split('\n').length, 1);
      assert.ok(!output.includes(reviewer));
    }
  }
  return { ready, stop, ended, checkOutput };
}

test('CLI startup is private, SIGTERM releases the store and the same provider recovers the receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trade-cli-'));
  const { address } = await generateIdentity();
  const owner = await generateIdentity();
  const processes = [];
  t.after(async () => {
    await Promise.all(processes.map(child => child.stop()));
    await rm(dir, { recursive: true, force: true });
  });
  const run = (...args) => {
    const child = launch(...args);
    processes.push(child);
    return child;
  };
  const first = run(dir, 'create', address, 0);
  const { origin, provider } = await first.ready();
  const packet = await sign(owner, provider, create);
  const saved = await submit(origin, packet, true);
  assert.equal(saved.ok, true);
  assert.deepEqual(await first.stop(), [0, null]);
  first.checkOutput();

  const next = run(dir, 'existing', address, 0);
  const reopened = await next.ready();
  assert.equal(reopened.provider, provider);
  const receipt = await sign(owner, provider, { op: 'receipt', target: packet.rid });
  assert.deepEqual(await submit(reopened.origin, receipt), saved);
  const { port } = new URL(reopened.origin);
  for (const args of [
    [dir, 'create', address, port], [dir, 'existing', address, 65536],
    [dir, 'existing', address, 0, ['--port', '0']], [dir, 'existing', 'invalid', 0],
  ]) {
    const failed = run(...args);
    assert.deepEqual(await failed.ended, [1, null]);
    failed.checkOutput(true);
  }
  assert.equal((await send(reopened.origin, '/v1/provider')).json().provider, provider);
  assert.deepEqual(await next.stop(), [0, null]);
  next.checkOutput();
  const wrong = run(dir, 'existing', (await generateIdentity()).address, 0);
  assert.deepEqual(await wrong.ended, [1, null]);
  wrong.checkOutput(true);
});

test('CLI uses one explicit separate escrow directory and refuses any restart in the wrong mode', async t => {
  const root = await mkdtemp(join(tmpdir(), 'trade-mode-'));
  const dir = join(root, 'trade');
  const ledger = join(root, 'escrow');
  const { address } = await generateIdentity();
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(child => child.stop()));
    await rm(root, { recursive: true, force: true });
  });
  function run(mode, ...extra) {
    const child = launch(dir, mode, address, 0, extra);
    children.push(child);
    return child;
  }
  async function denied(mode, ...extra) {
    const child = run(mode, ...extra);
    assert.deepEqual(await child.ended, [1, null]);
    child.checkOutput(true);
  }
  await denied('create', '--escrow-dir', '');
  await denied('create', '--escrow-dir', dir);
  await denied('create', '--escrow-dir', ledger, '--escrow-dir', ledger);
  const initial = run('create', '--escrow-dir', ledger);
  const { origin, provider } = await initial.ready();
  const info = (await send(origin, '/v1/provider')).json();
  assert.equal(info.provider, provider);
  assert.equal(info.simulation, true);
  assert.equal(info.rules, 'trade-3.2');
  assert.match(info.ledger, /^[a-f0-9]{32}$/);
  assert.deepEqual(await initial.stop(), [0, null]);
  initial.checkOutput();

  await denied('existing');
  await denied('existing', '--escrow-dir', join(root, 'missing'));
  const resumed = run('existing', '--escrow-dir', ledger);
  const reopened = await resumed.ready();
  assert.deepEqual((await send(reopened.origin, '/v1/provider')).json(), info);
  assert.deepEqual(await resumed.stop(), [0, null]);
  resumed.checkOutput();
});

async function checkPinnedRules(t, rules) {
  const root = await mkdtemp(join(tmpdir(), 'trade-human-'));
  const dir = join(root, 'trade');
  const ledger = ['--escrow-dir', join(root, 'ledger')];
  const reviewer = (await generateIdentity()).address;
  const arbitrator = (await generateIdentity()).address;
  const authority = ['--arbitrator', arbitrator];
  const selection = ['--rules', 'trade-3.5'];
  const current = rules === 'trade-3.5';
  const options = [...ledger, ...authority, ...(current ? selection : [])];
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(child => child.stop()));
    await rm(root, { recursive: true, force: true });
  });
  function run(mode, flags) {
    const child = launch(dir, mode, reviewer, 0, flags);
    children.push(child);
    return child;
  }
  async function refuse(mode, flags) {
    const child = run(mode, flags);
    assert.deepEqual(await child.ended, [1, null]);
    child.checkOutput(true);
  }
  await refuse('create', authority);
  await refuse('create', [...ledger, '--arbitrator', 'invalid']);
  await refuse('create', [...ledger, '--arbitrator', reviewer]);
  await refuse('create', [...ledger, ...authority, ...authority]);
  if (current) {
    await refuse('create', [...authority, ...selection]);
    await refuse('create', [...ledger, ...selection]);
    await refuse('create', [...ledger, ...authority, '--rules', 'trade-3.3']);
    await refuse('create', [...options, ...selection]);
  }
  async function inspect(mode) {
    const child = run(mode, options);
    const { origin } = await child.ready();
    const info = (await send(origin, '/v1/provider')).json();
    assert.equal(info.rules, rules);
    assert.equal(info.arbitrator, arbitrator);
    assert.deepEqual(await child.stop(), [0, null]);
    child.checkOutput();
    return info;
  }
  const initial = await inspect('create');
  await refuse('existing', []);
  await refuse('existing', ledger);
  await refuse('existing', [...ledger, '--arbitrator', (await generateIdentity()).address]);
  await refuse('existing', current ? [...ledger, ...authority] : [...options, ...selection]);
  assert.deepEqual(await inspect('existing'), initial);
}

for (const rules of ['trade-3.3', 'trade-3.5']) {
  test(rules + ' requires distinct roles and rejects incompatible rules on restart', t => checkPinnedRules(t, rules));
}
