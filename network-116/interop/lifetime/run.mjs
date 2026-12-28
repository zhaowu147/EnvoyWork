import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { measureDirectory } from './directory.mjs';
import { measureMailbox } from './mailbox.mjs';
import { elapsed } from './measure.mjs';
import { project } from './planning.mjs';

const publicErrors = ['INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT', 'CAPACITY', 'UNAVAILABLE', 'UNSUPPORTED'];

// The clock override is confined to this standalone process. Never log an
// exception, assertion value, endpoint, filename or generated identity.
async function run() {
  const started = performance.now();
  const wallClock = Date.now;
  let simulated = 1_800_000_000_000;
  let stage = 'options';
  let interrupted = false;
  let space;
  let result;

  function advance(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Error();
    simulated += ms;
  }

  function stop() {
    interrupted = true;
  }

  async function pause() {
    await setImmediate();
    if (interrupted) throw new Error();
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (process.argv.length !== 2 || process.versions.node.split('.')[0] !== '24') {
      throw Object.assign(new Error(), { code: 'INVALID_INPUT' });
    }
    stage = 'setup';
    space = mkdtempDisposableSync(join(tmpdir(), 'ew-lifetime-'));
    Date.now = () => simulated;
    await pause();
    stage = 'directory';
    const directory = await measureDirectory({
      path: join(space.path, 'public.sqlite'), meshPath: join(space.path, 'mesh.sqlite'), advance, pause,
    });
    await pause();
    stage = 'mailbox';
    const mailbox = await measureMailbox({ path: join(space.path, 'mail.sqlite'), advance, pause });
    await pause();
    stage = 'projection';
    result = { ok: true, measured: { directory, mailbox }, projected: project(directory, mailbox) };
  } catch (error) {
    let code = publicErrors.includes(error?.code) ? error.code : 'CHECK_FAILED';
    if (stage === 'setup') code = 'UNAVAILABLE';
    if (interrupted) code = 'INTERRUPTED';
    result = { ok: false, stage, code };
  } finally {
    Date.now = wallClock;
    try {
      space?.remove();
      result.temporaryRemoved = Boolean(space);
    } catch {
      result = { ok: false, stage: 'cleanup', code: 'UNAVAILABLE', temporaryRemoved: false };
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  result.durationMs = elapsed(started);
  result.peakKiB = process.resourceUsage().maxRSS;
  if (!result.ok) process.exitCode = 1;
  console.log(JSON.stringify(result));
}

if (import.meta.main) await run();
