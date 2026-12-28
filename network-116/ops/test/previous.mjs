// As in interop/offline/sites.mjs, extract only the bytes authenticated
// against the caller's fixed release digests. Never open a live data directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

function stage(root, version, role, file, digest) {
  let input;
  try {
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16 * 1024 * 1024);
    input = readFileSync(file);
  } catch {
    assert.fail('previous archive unavailable');
  }
  assert.ok(createHash('sha256').update(input).digest('hex') === digest, 'previous archive mismatch');
  const cwd = join(root, version + '-' + role);
  mkdirSync(cwd, { mode: 0o700 });
  execFileSync('/usr/bin/tar', ['-xf', '-'], {
    cwd, input, env: {}, timeout: 8000, stdio: ['pipe', 'ignore', 'ignore'],
  });
  return cwd;
}

export function previous(root, version, frozen) {
  const { values } = parseArgs({ options: { server: { type: 'string' }, assistant: { type: 'string' } } });
  return {
    server: stage(root, version, 'server', values.server, frozen.server),
    assistant: stage(root, version, 'assistant', values.assistant, frozen.assistant),
  };
}
