// Used only for a configured feed. The store receives the public key, never
// the private KeyObject. File checks follow the private files in witness/store.
import { createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { signDisplay } from '../core/display.mjs';
import { feedKey, parseFeedRequest, signFeed } from '../core/feed.mjs';

const pem = /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/]+(?:\r?\n[A-Za-z0-9+/]+)*={0,2}\r?\n-----END PRIVATE KEY-----(?:\r?\n)?$/;

function checkFile(stat, prior) {
  if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o7777) !== 0o600
      || stat.nlink !== 1 || stat.size < 1 || stat.size > 4096
      || (prior && (prior.dev !== stat.dev || prior.ino !== stat.ino
        || prior.size !== stat.size || prior.ctimeMs !== stat.ctimeMs))) throw new Error();
}

function readKey(path, database) {
  const stat = lstatSync(path);
  checkFile(stat);
  // Existing SQLite files may legitimately have a recovery journal.
  // Never allow SQLite to recover over or unlink the signer's input.
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const other = lstatSync(database + suffix, { throwIfNoEntry: false });
    if (stat.dev === other?.dev && stat.ino === other.ino) throw new Error();
  }
  const bytes = Buffer.alloc(stat.size);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkFile(fstatSync(fd), stat);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error();
    checkFile(fstatSync(fd), stat);
    // The PEM decoder alone can accept unrelated text or another key after
    // the first block. Require one unencrypted PKCS#8 envelope.
    if (!pem.test(bytes.toString('latin1'))) throw new Error();
    return createPrivateKey({ key: bytes, format: 'pem', type: 'pkcs8' });
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

export function openFeedSigner(path, database) {
  const privateKey = readKey(path, database);
  const key = feedKey(privateKey);

  function respond(store, input, display = false) {
    const { pair, stamp, node } = store;
    const request = parseFeedRequest(input);
    if (request.pair !== pair || request.stamp !== stamp) {
      throw Object.assign(new Error(), { code: 'INVALID_INPUT' });
    }
    const { mode, after, base } = request;
    const cursor = { mode, after, base };
    const pin = { node, pair, stamp, key };
    // Synchronous snapshot and signature. Start the lifetime before the
    // read, never grant extra time for a slow database or signing operation.
    const at = Date.now();
    if (!display) return signFeed(pin, privateKey, request, store.feed(cursor), at);
    const { page, root } = store.displayFeed(cursor);
    const signed = signFeed(pin, privateKey, request, page, at);
    const seal = mode === 'delta' && !page.more && !page.reset
      ? signDisplay(pin, privateKey, { tip: page.tip, root, at })
      : null;
    return { page: signed, seal };
  }
  return Object.freeze({ key, respond });
}
