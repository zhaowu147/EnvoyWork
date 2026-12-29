import { isolated } from './journey.mjs';

export function decision(archive) {
  return isolated(archive, 'decision');
}

if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  process.umask(0o077);
  const report = process.argv.length <= 3 ? decision(process.argv[2]) : { ok: false, phase: 'usage' };
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
