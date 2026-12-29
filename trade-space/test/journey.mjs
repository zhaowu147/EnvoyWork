// The source-side launcher handles archive verification only. The exercise
// runs outside this tree with access to the extracted release and scratch files.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pack, verify } from '../ops/package.mjs';

export function journey(path) {
  return isolated(path, false);
}

export function isolated(path, simulation) {
  const scenarios = { dispute: 'case.mjs', operators: 'independence.mjs', decision: 'single.mjs' };
  const review = Object.hasOwn(scenarios, simulation);
  const driver = review ? scenarios[simulation] : simulation ? 'settlement.mjs' : 'exercise.mjs';
  let phase = 'package';
  try {
    using temp = mkdtempDisposableSync(join(tmpdir(), 'trade-journey-'));
    const base = realpathSync(temp.path);
    const archive = path ? resolve(path) : join(base, 'build.tar');
    if (!path) pack(archive);
    const bytes = verify(archive);
    phase = 'extract';
    const product = join(base, 'release');
    const work = join(base, 'work');
    mkdirSync(product, { mode: 0o700 });
    mkdirSync(work, { mode: 0o700 });
    const unpack = spawnSync('/usr/bin/tar', ['-xf', '-'], {
      cwd: product, env: {}, input: bytes, timeout: 5000,
    });
    if (unpack.status !== 0) return { ok: false, phase };
    phase = 'isolate';
    const helpers = review ? ['review.mjs'] : [];
    for (const name of [driver, 'wire.mjs', ...helpers]) {
      copyFileSync(new URL(name, import.meta.url), join(base, name));
    }
    const run = spawnSync(process.execPath, [
      '--permission', '--allow-child-process', '--allow-fs-read=' + base, '--allow-fs-write=' + work,
      join(base, driver), '--isolated',
    ], { cwd: base, env: {}, timeout: 80_000, encoding: 'utf8', maxBuffer: 16 * 1024 });
    if (run.error || run.signal) return { ok: false, phase };
    const report = JSON.parse(run.stdout);
    if (run.status !== 0 && report.ok !== false) return { ok: false, phase };
    return report;
  } catch {
    return { ok: false, phase };
  }
}

if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  process.umask(0o077);
  const report = process.argv.length <= 3 ? journey(process.argv[2]) : { ok: false, phase: 'usage' };
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
