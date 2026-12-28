// Only the pinned original packager may interpret the old file lists.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const current = resolve(import.meta.dirname, '../..');
const pinned = {
  'source.tar.gz': '7b104039ccda309055a5d82bd430b1514b742001d625b65dd06a05bf673d42e0',
  'server.tar': '425e458eab08c4085ab236fd4ce05b0aa3047630599aea283d12d250074a4e46',
  'assistant.tar': '5f76cc98a279781e63bf67fbf41511bf96036312bd6db78343c669f19d274a36',
  'ops/package.mjs': '465fc96666024159b98495fbf292cc8f1604cfc6918209bb476a75c0fffdc724',
  'ops/files.mjs': '911229727c76f669ea9b6a34b388290b4a0050139d19fc5dff114a3a37ab971b',
  'ops/tar.mjs': '2f2885c01683dcb716515cb427f349857ab19df4f6e91b3536c05e7a421c10f5',
};

function verified(path, key) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.size <= 16 * 1024 * 1024 && realpathSync(path) === path);
  const bytes = readFileSync(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), pinned[key]);
  return bytes;
}

function run(cwd, program, args, input) {
  const result = spawnSync(program, args, { cwd, env: {}, timeout: 10_000, input });
  assert.equal(result.status, 0);
}

function original(root, supplied) {
  const archive = name => verified(join(current, '../output/EnvoyWork-116-phase6-' + name), name);
  if (supplied === undefined) {
    run(root, '/usr/bin/tar', ['-xzf', '-'], archive('source.tar.gz'));
  } else {
    assert.ok(isAbsolute(supplied));
  }
  const source = realpathSync(supplied ?? join(root, 'network-116'));
  for (const name of ['ops/package.mjs', 'ops/files.mjs', 'ops/tar.mjs']) {
    verified(join(source, name), name);
  }
  for (const role of ['server', 'assistant']) {
    writeFileSync(join(root, 'old-' + role + '.tar'), archive(role + '.tar'), { flag: 'wx', mode: 0o600 });
  }
  return source;
}

export async function stage(root, old, supplied) {
  const source = old ? original(root, supplied) : current;
  function prepare(role) {
    const folder = join(root, (old ? 'old-' : 'new-') + role);
    const archive = folder + '.tar';
    // Like test/runtime.mjs, let the packager fsync its own new files.
    // The server processes run separately with --permission.
    const call = (action, ...extra) => run(root, process.execPath, [
      join(source, 'ops/package.mjs'), ...(role === 'assistant' ? ['--assistant'] : []),
      action, archive, ...extra,
    ]);
    if (!old) call('pack');
    call('verify');
    call('stage', folder);
    return folder;
  }
  const server = prepare('server');
  const assistant = prepare('assistant');
  const load = name => import(pathToFileURL(join(assistant, name, 'index.mjs')).href);
  return { server, api: await load('assistant'), core: await load('core'), old };
}
