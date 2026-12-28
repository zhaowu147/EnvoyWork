import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const actor = fileURLToPath(new URL('./assistant-actor.mjs', import.meta.url));

export function privateSpace(kit, name) {
  const dir = join(kit.root, name);
  mkdirSync(dir, { mode: 0o700 });
  return join(dir, 'personal.sqlite');
}

// Confirmation is an explicit synthetic decision in the test process. Each
// operation starts a brand new assistant. Search has no access to any host.
export async function operate(kit, input, decide, interruptBeforeDelivery) {
  const execArgv = ['--permission', '--allow-fs-read=' + actor, '--allow-fs-read=' + kit.client];
  if (input.file) {
    assert.ok(!['find', 'people'].includes(input.action));
    const space = dirname(input.file);
    execArgv.push('--allow-fs-read=' + space, '--allow-fs-write=' + space);
  }
  const worker = fork(actor, ['--isolated-assistant'], {
    cwd: kit.client, env: {}, execArgv, silent: true, timeout: 15_000, killSignal: 'SIGKILL',
  });
  if (interruptBeforeDelivery) {
    interruptBeforeDelivery.dropNextSubmit('before', () => worker.kill('SIGKILL'));
  }
  let output = '';
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
  }
  const closed = once(worker, 'close');
  const messages = on(worker, 'message', { close: ['close'] });
  let reply;
  let confirmations = 0;
  try {
    worker.send(input);
    for await (const [message] of messages) {
      if (message.preview) {
        const preview = message.preview;
        assert.equal(++confirmations, 1);
        assert.equal(preview.action, input.action);
        assert.equal(preview.node, new URL(input.entry).origin);
        if (input.peer) {
          assert.equal(preview.peer, input.peer);
          assert.match(preview.pair, /^[a-zA-Z0-9_-]{43}$/);
        }
        assert.ok(preview.id);
        if (input.id) assert.equal(preview.id, input.id);
        const text = JSON.stringify(preview);
        if (input.draft) {
          assert.ok(text.includes(input.draft.text));
          for (const word of input.draft.keywords) assert.ok(text.includes(word));
        }
        assert.equal(typeof decide, 'function', 'unexpected request for a new decision');
        worker.send({ decision: await decide(preview) });
      } else {
        assert.equal(reply, undefined);
        reply = message;
      }
    }
    const termination = await closed;
    if (interruptBeforeDelivery) {
      assert.deepEqual(termination, [null, 'SIGKILL']);
      assert.equal(interruptBeforeDelivery.report().attempts, 1);
      assert.equal(confirmations, 1);
      assert.equal(reply, undefined);
      return;
    }
    assert.deepEqual(termination, [0, null]);
    assert.equal(output.length, 0, 'unexpected assistant process logs');
    assert.ok(reply);
    assert.equal(confirmations, decide ? 1 : 0);
    return reply;
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await closed;
  }
}

export function checkSuccess(response, status, node, version, previous) {
  assert.equal(response.error, undefined);
  const { result, identity } = response;
  assert.equal(result.status, status);
  assert.equal(result.node, node);
  assert.equal(result.version, version);
  assert.equal(result.owner, identity.owner);
  assert.equal(identity.state, 'ready');
  assert.ok(result.id && result.owner.startsWith('ew1:'));
  if (previous) {
    assert.equal(result.owner, previous.owner);
    assert.equal(result.id, previous.id);
  }
  return result;
}
