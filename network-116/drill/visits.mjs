import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const script = fileURLToPath(new URL('./participant.mjs', import.meta.url));
const steps = new Set(['START', 'IMPORT', 'JOIN', 'FIND', 'REMOVAL', 'RESOLVE', 'HOST', 'PAIR',
  'PUBLISH', 'ASK', 'RECEIVE', 'ANSWER', 'CONFIRM']);
const reasons = new Set(['INVALID_INPUT', 'INVALID_RECORD', 'CAPACITY', 'UNAVAILABLE', 'CONFLICT', 'UNSUPPORTED']);

// The host knows the loopback allowlist. Participants get exactly one URL.
// Digests returned by the child are used for comparison only, never routed.
export function createVisits({ assistantRoot, fleet }) {
  const live = new Map();
  let stopped = false;

  async function run(action, entry, folder) {
    if (stopped) throw new Error('STOPPED');
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + script, '--allow-fs-read=' + join(assistantRoot, 'assistant'),
      '--allow-fs-read=' + join(assistantRoot, 'core'),
      '--allow-fs-read=' + join(assistantRoot, 'transport', 'witness.mjs'),
      '--allow-fs-read=' + folder, '--allow-fs-write=' + folder, script,
    ], { cwd: folder, env: { TMPDIR: folder }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });

    let report;
    let problem;
    const exited = new Promise(resolve => child.once('close', resolve));
    live.set(child, exited);
    const fail = () => { problem ??= 'WORKER_FAILED'; };
    child.on('error', fail);
    child.on('message', message => {
      if (Number.isSafeInteger(message.request)) {
        const index = fleet.origins.indexOf(message.node);
        const allowed = action === 'isolated' ? message.node === entry : index >= 0 && fleet.alive(index);
        if (child.connected) child.send({ request: message.request, allowed }, error => { if (error) fail(); });
      } else if (steps.has(message.failure)) {
        problem = message.failure + '_' + (reasons.has(message.code) ? message.code : 'FAILED');
      } else if (message.report && !report) {
        report = message.report;
      } else fail();
    });
    const timer = setTimeout(() => {
      problem = 'WORKER_TIMEOUT';
      child.kill('SIGKILL');
    }, 45_000);
    try {
      child.send({ action, entry, assistantRoot }, error => { if (error) fail(); });
      const code = await exited;
      if (problem || code !== 0 || !report) throw new Error(problem ?? 'WORKER_EXITED');
      return report;
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      live.delete(child);
    }
  }

  async function close() {
    stopped = true;
    for (const child of live.keys()) child.kill('SIGKILL');
    await Promise.all(live.values());
  }
  return { run, close };
}
