import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ASSISTANT_FILES, FILES } from './files.mjs';
import { archive } from './tar.mjs';

const ROOT = dirname(import.meta.dirname);
const MIB = 1024 * 1024;
const SUMS = 'SHA256SUMS';

function requireValid(valid) {
  if (!valid) throw new Error('Invalid release input');
}

// Bound reads even if a file grows after the initial check.
function readRegular(path, maxBytes, exact = false) {
  const before = lstatSync(path);
  requireValid(before.isFile() && before.nlink === 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireValid(stat.isFile() && stat.nlink === 1 &&
      stat.dev === before.dev && stat.ino === before.ino);
    requireValid(stat.size > 0 && stat.size <= maxBytes && (!exact || stat.size === maxBytes));
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      requireValid(count > 0);
      offset += count;
    }
    const after = fstatSync(fd);
    requireValid(after.size === stat.size && after.ctimeMs === stat.ctimeMs);
    return data;
  } finally {
    closeSync(fd);
  }
}

function snapshot(files) {
  const entries = new Map();
  let remaining = 16 * MIB;
  let manifest = '';
  requireValid(files.length > 0);
  for (const name of files.toSorted()) {
    requireValid(name !== SUMS && !entries.has(name) && name.length <= 100);
    const parts = name.split('/');
    requireValid(parts.every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)));
    const file = parts.pop();
    let parent = ROOT;
    for (const part of parts) {
      parent = join(parent, part);
      requireValid(lstatSync(parent).isDirectory());
    }
    const data = readRegular(join(parent, file), Math.min(MIB, remaining));
    remaining -= data.length;
    entries.set(name, data);
    manifest += createHash('sha256').update(data).digest('hex') + '  ' + name + '\n';
  }
  entries.set(SUMS, Buffer.from(manifest));
  return entries;
}

function writeNew(path, data) {
  writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true });
}

function run(argv) {
  const assistant = argv[0] === '--assistant';
  const [command, ...args] = assistant ? argv.slice(1) : argv;
  const arity = new Map([['manifest', 0], ['pack', 1], ['verify', 1], ['stage', 2]]);
  requireValid(args.length === arity.get(command) && args.every(Boolean));
  const entries = snapshot(assistant ? ASSISTANT_FILES : FILES);
  if (command === 'manifest') {
    process.stdout.write(entries.get(SUMS));
    return;
  }
  const [path, destination] = args;
  const expected = archive(entries);
  if (command === 'pack') {
    writeNew(path, expected);
    return;
  }
  requireValid(readRegular(path, expected.length, true).equals(expected));
  if (command === 'stage') {
    // Never interpret archive paths. Write the same snapshot we just compared.
    mkdirSync(destination, { mode: 0o700 });
    for (const [name, data] of entries) {
      const output = join(destination, name);
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      writeNew(output, data);
    }
  }
}

try {
  run(process.argv.slice(2));
} catch {
  console.error('116 package operation failed. Check arguments, source list, archive and destination.');
  process.exitCode = 1;
}
