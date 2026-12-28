import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const driver = fileURLToPath(new URL('./mail-actor.mjs', import.meta.url));

export async function participant(t, kit, options, name, entry, create, peer) {
  const folder = join(kit.root, name);
  if (create) mkdirSync(folder, { mode: 0o700 });
  const worker = fork(driver, ['--mail-actor'], {
    cwd: kit.client, env: {}, silent: true, killSignal: 'SIGKILL', timeout: 60_000,
    execArgv: [
      '--permission', '--allow-fs-read=' + driver, '--allow-fs-read=' + kit.client,
      '--allow-fs-read=' + folder, '--allow-fs-write=' + folder,
    ],
  });
  let logged = false;
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', () => { logged = true; });
  const closed = once(worker, 'close');
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await closed;
    assert.ok(!logged, 'assistant wrote unexpected output');
  });

  async function act(action, args = {}) {
    if (action === 'close') {
      worker.send({ action });
      assert.deepEqual(await closed, [0, null]);
      return;
    }
    const response = once(worker, 'message', { signal: AbortSignal.timeout(15_000) });
    worker.send({ action, ...args });
    const [reply] = await response;
    return reply;
  }
  const ready = await act('ready', { entry, peer, folder, create, ...options });
  assert.equal(ready.error, undefined);
  assert.equal(ready.sites, peer || options.origins ? 2 : 1);
  return act;
}

export function session() {
  return { marker: randomBytes(24).toString('hex'), until: Date.now() + 3_600_000 };
}

export function stored(reply, copies = 1) {
  assert.equal(reply.error, undefined);
  assert.equal(reply.status, 'stored');
  assert.equal(reply.copies, copies);
  assert.ok(reply.previewed && reply.thread && reply.mid);
}

export function refused(reply) {
  assert.ok(['denied', 'expired'].includes(reply.status)
    || ['CONFLICT', 'FORBIDDEN', 'INVALID_INPUT', 'INVALID_RECORD', 'UNAUTHORIZED'].includes(reply.error),
  'expected an explicit refusal');
}

export function delivered(receipt, sent, kind) {
  assert.equal(receipt.error, undefined);
  assert.equal(receipt.letters.length, 1);
  const [message] = receipt.letters;
  assert.equal(message.kind, kind);
  assert.ok(message.thread === sent.thread && message.mid === sent.mid);
  if (!['reject', 'stop'].includes(kind)) assert.ok(message.matches);
}
