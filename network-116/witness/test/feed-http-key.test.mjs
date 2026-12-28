import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../server.mjs', import.meta.url));
const pkcs8 = { type: 'pkcs8', format: 'pem' };

test('feed CLI refuses invalid key options and files before creating any store', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  mkdirSync(data, { mode: 0o700 });
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));

  const args = [script, '--db', join(data, 'fresh'), '--mode', 'create',
    '--a', 'http://127.0.0.1:10101', '--b', 'http://127.0.0.1:10102',
    '--origin', 'http://127.0.0.1:' + port, '--port', String(port), '--feed-key'];
  function refused(reason, ...values) {
    const result = spawnSync(process.execPath, [...args, ...values], {
      env: {}, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    // Never echo child output in assertion diagnostics, even on unexpected startup.
    assert.equal(result.status, 1, reason);
    assert.ok(result.stdout === '', reason);
    assert.ok(result.stderr === 'UNAVAILABLE\n', reason);
    assert.equal(readdirSync(data).length, 0, reason);
  }

  function file(name, content, mode = 0o600) {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
    chmodSync(path, mode);
    return path;
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export(pkcs8);
  const valid = file('valid', pem);
  refused('missing argument');
  refused('blank argument', ' ');
  refused('duplicate option', valid, '--feed-key', valid);
  refused('absent file', join(dir, 'absent'));
  refused('directory', dir);
  refused('group readable', file('shared', pem, 0o640));
  refused('owner read only', file('readonly', pem, 0o400));
  const symlink = join(dir, 'symlink');
  symlinkSync(valid, symlink);
  refused('symbolic link', symlink);
  const hardlink = join(dir, 'hardlink');
  linkSync(file('original', pem), hardlink);
  refused('multiple links', hardlink);

  refused('empty', file('empty', ''));
  refused('malformed PEM', file('broken', pem.replace(/^M.+$/m, '!!!')));
  refused('multiple PEM blocks', file('multiple', pem + pem));
  refused('over 4096 bytes', file('oversize', pem.padEnd(4097, '\n')));
  refused('public key', file('public', publicKey.export({ type: 'spki', format: 'pem' })));
  refused('wrong algorithm', file('other', generateKeyPairSync('x25519').privateKey.export(pkcs8)));
  refused('binary key', file('binary', privateKey.export({ ...pkcs8, format: 'der' })));
});
