// Deterministic POSIX ustar, regular files only. Verification reconstructs the
// trusted result before ever handing archive bytes to a development extractor.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempDisposableSync,
  openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { files } from './files.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const block = 512;
const limit = 16 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function check(condition) {
  if (!condition) throw new Error('Invalid package input');
}

function readRegular(path, maximum) {
  check(lstatSync(path).isFile());
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.size > 0 && info.size <= maximum);
    const bytes = Buffer.alloc(info.size);
    for (let pos = 0; pos < bytes.length;) {
      const count = readSync(fd, bytes, pos, bytes.length - pos);
      check(count > 0);
      pos += count;
    }
    check(readSync(fd, Buffer.alloc(1)) === 0);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function header(name, size) {
  const out = Buffer.alloc(block);
  function octal(offset, length, number) {
    const digits = number.toString(8).padStart(length - 1, '0');
    check(digits.length === length - 1);
    out.write(digits, offset, 'ascii');
  }
  check(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[a-z0-9]+)?$/.test(name) && name.length < 100);
  out.write(name, 0, 'ascii');
  octal(100, 8, 0o644);
  octal(108, 8, 0); // uid
  octal(116, 8, 0); // gid
  octal(124, 12, size);
  octal(136, 12, 0); // mtime
  out.fill(32, 148, 156);
  out[156] = 48; // regular file
  out.write('ustar\x0000', 257, 'ascii');
  octal(148, 7, out.reduce((sum, byte) => sum + byte, 0));
  out[154] = 0;
  return out;
}

export function build() {
  const chunks = [];
  const hashes = [];
  let remaining = limit - 2 * block;
  function add(name, data) {
    const entry = header(name, data.length);
    const tail = Buffer.alloc((block - data.length % block) % block);
    remaining -= entry.length + data.length + tail.length;
    check(remaining >= 0);
    chunks.push(entry, data, tail);
  }
  check(new Set(files).size === files.length && !files.includes('SHA256SUMS'));
  for (const name of files.toSorted()) {
    const path = join(root, name);
    check(realpathSync(path) === path);
    const bytes = readRegular(path, remaining);
    add(name, bytes);
    hashes.push(sha(bytes) + '  ' + name + '\n');
  }
  add('SHA256SUMS', Buffer.from(hashes.join('')));
  return Buffer.concat([...chunks, Buffer.alloc(2 * block)]);
}

export function pack(path) {
  const bytes = build();
  using staging = mkdtempDisposableSync(join(dirname(resolve(path)), '.trade-pack-'));
  const file = join(staging.path, 'trade.tar');
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
  linkSync(file, path); // Publish complete bytes only, never replace another file.
  return bytes;
}

export function verify(path) {
  const trusted = build();
  const supplied = readRegular(path, trusted.length);
  check(trusted.equals(supplied));
  return supplied;
}

if (import.meta.main) {
  const [action, path] = process.argv.slice(2);
  try {
    check(process.argv.length === 4 && path && (action === 'pack' || action === 'verify'));
    const bytes = action === 'pack' ? pack(path) : verify(path);
    console.log(JSON.stringify({ ok: true, action, files: files.length, bytes: bytes.length, sha256: sha(bytes) }));
  } catch {
    console.log(JSON.stringify({ ok: false, error: 'PACKAGE_CHECK_FAILED' }));
    process.exitCode = 1;
  }
}
