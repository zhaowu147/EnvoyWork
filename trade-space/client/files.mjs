import {
  closeSync, constants, fstatSync, linkSync, openSync,
  readSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { dirname, join } from 'node:path';
import { digest, generateIdentity, newId } from '../protocol/client.mjs';
import { isAddress, parseJSON } from '../protocol/verify.mjs';

export const fileLimit = 1024 * 1024;
export const bodyLimit = 2 * fileLimit;

export function check(condition, code = 'INVALID') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export function decode(bytes) {
  return parseJSON(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

export function readFile(path, limit, privateFile = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0);
    if (privateFile) {
      check(stat.uid === process.geteuid?.() && stat.nlink === 1
        && [0o400, 0o600].includes(stat.mode & 0o7777), 'DENIED');
    }
    check(stat.size <= limit, 'LIMIT');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (n === 0) break;
      offset += n;
    }
    check(offset === stat.size, 'CONFLICT');
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

// Publish only complete files. A link fails atomically if the destination
// already exists, including an existing symlink or a concurrent creation.
export function writeFresh(path, bytes) {
  const temp = join(dirname(path), '.trade-' + newId());
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_SYNC;
  const fd = openSync(temp, flags, 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

export async function keygen(path) {
  const identity = await generateIdentity();
  writeFresh(path, JSON.stringify(identity) + '\n');
  return { address: identity.address };
}

export function identityAt(path) {
  const bytes = readFile(path, 4096, true);
  try {
    const identity = decode(bytes);
    check(isAddress(identity?.address) && typeof identity.privateKey === 'string'
      && Object.keys(identity).length === 2);
    const key = createPrivateKey({
      key: Buffer.from(identity.privateKey, 'base64url'), format: 'der', type: 'pkcs8',
    });
    check(key.asymmetricKeyType === 'ed25519'
      && key.export({ format: 'der', type: 'pkcs8' }).toString('base64url') === identity.privateKey
      && 'trade1_' + createPublicKey(key).export({ format: 'jwk' }).x === identity.address);
    return identity;
  } catch {
    check(false);
  } finally {
    bytes.fill(0);
  }
}

export async function actionInput(path, stdin) {
  if (path) return decode(readFile(path, bodyLimit));
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    check(size <= bodyLimit, 'LIMIT');
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks, size));
}

// Prevent accidentally attaching a portable trade identity as a revision.
export function guardAttachment(bytes, identity) {
  check(!bytes.includes(identity.privateKey), 'DENIED');
  if (!bytes.includes('"privateKey"')) return;
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { return; }
  check(!isAddress(value?.address) || typeof value.privateKey !== 'string', 'DENIED');
}

export async function verifiedBytes(result, action, expected) {
  check(result?.file === action.file && result.version === action.version && Object.keys(result).length === 6
    && typeof result.name === 'string' && typeof result.content === 'string'
    && result.content.length <= 4 * Math.ceil(fileLimit / 3)
    && Number.isSafeInteger(result.size) && result.size > 0 && result.size <= fileLimit, 'UNAVAILABLE');
  const bytes = Buffer.from(result.content, 'base64');
  check(bytes.length === result.size && bytes.toString('base64') === result.content
    && await digest(bytes) === result.digest, 'UNAVAILABLE');
  check(expected === undefined || result.digest === expected, 'CONFLICT');
  return bytes;
}
