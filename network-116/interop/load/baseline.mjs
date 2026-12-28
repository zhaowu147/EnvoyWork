import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const hashes = {
  'release.sha256': '92abe4e258615c11cdc608cc16724f4db46d2451be1827cbacd9cba2ae220441',
  'source.tar.gz': '4fd8c17d9976ac70229a7c9652a59b0c3e3a71ed6ca4999b97a923e50c8f2e14',
  'server.tar': '9fd6c5beb0f252e97fceae985b001ec760d7208003182cd6cede584fb5c95dd1',
  'assistant.tar': '3453a30ee3e7b13d3e709b00db959b821b731564ab3a4e5586feab299c0e1bfb',
};

function verified(name) {
  const file = join(import.meta.dirname, '../../../output', 'EnvoyWork-116-g2-' + name);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error();
  const bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== hashes[name]) throw new Error();
  return bytes;
}

function run(cwd, program, args, input) {
  const result = spawnSync(program, args, {
    cwd, input, env: {}, timeout: 10_000, killSignal: 'SIGKILL',
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (result.error || result.status !== 0) throw new Error();
}

export function stageBaseline(root) {
  try {
    if (!isAbsolute(root)) throw new Error();
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
      throw new Error();
    }
    const folder = join(root, 'frozen-g2');
    mkdirSync(folder, { mode: 0o700 });
    verified('release.sha256');
    const source = verified('source.tar.gz');
    const roles = ['server', 'assistant'];
    for (const role of roles) {
      writeFileSync(join(folder, role + '.tar'), verified(role + '.tar'), { flag: 'wx', mode: 0o600 });
    }
    run(folder, '/usr/bin/tar', ['-xzf', '-'], source);
    const packager = join(folder, 'network-116/ops/package.mjs');
    const result = {};
    for (const role of roles) {
      const args = role === 'assistant' ? [packager, '--assistant'] : [packager];
      const archive = join(folder, role + '.tar');
      const target = join(folder, role);
      run(folder, process.execPath, [...args, 'verify', archive]);
      run(folder, process.execPath, [...args, 'stage', archive, target]);
      const entry = role === 'assistant' ? 'assistant/index.mjs' : 'server.mjs';
      if (!lstatSync(join(target, entry)).isFile()) throw new Error();
      result[role] = target;
    }
    return result;
  } catch {
    throw Object.assign(new Error('BASELINE_UNAVAILABLE'), { code: 'BASELINE_UNAVAILABLE' });
  }
}
