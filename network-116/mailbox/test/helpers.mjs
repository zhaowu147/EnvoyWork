import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOwner } from '../../core/index.mjs';
import {
  createEncryptionKey, hashMail, mailId, signControl, verifyReceipt,
} from '../../core/mail.mjs';
import { openMailbox } from '../index.mjs';

export const base = 1_800_000_000_000;
export const lifetime = 30 * 86400_000;

export function fixture(t, disk = false) {
  const root = disk && mkdtempSync(join(tmpdir(), 'ew116-mail-'));
  const path = disk ? join(root, 'mail.sqlite') : ':memory:';
  const handles = [];
  function open() {
    const handle = openMailbox({ path });
    handles.push(handle);
    return handle;
  }
  function inspect(action) {
    const db = new DatabaseSync(path);
    try {
      return action(db);
    } finally {
      db.close();
    }
  }
  t.after(() => {
    for (const handle of handles) handle.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  return { open, inspect };
}

export function send(server, input, source = 'local') {
  const signed = server.handle(input, source);
  const receipt = verifyReceipt(signed, server.key);
  assert.ok(receipt.request === hashMail(input));
  return receipt.result;
}

export function locator(packet) {
  return { mid: packet.mid, digest: hashMail(packet) };
}

export function status(packet) {
  return { action: 'status', box: packet.box, ...locator(packet) };
}

export function recipient() {
  const { owner: box, privateKey } = createOwner();
  const encryption = createEncryptionKey();
  function control(server, action, data = {}) {
    return signControl({
      action, box, key: server.key, at: Date.now(), nonce: mailId(), ...data,
    }, privateKey);
  }
  function reserve(server, until = Date.now() + 3600_000) {
    const result = send(server, control(server, 'reserve', { x: encryption.x, until }));
    assert.ok(result.state === 'reserved' && result.box === box
      && result.x === encryption.x && result.until === until);
  }
  function packet(options = {}, bytes = 256) {
    return {
      box, at: Date.now(), mid: mailId(), enc: randomBytes(32).toString('base64url'),
      ct: randomBytes(bytes).toString('base64url'), ...options,
    };
  }
  return { box, encryption, control, packet, reserve };
}

export function put(server, packet, source) {
  return send(server, { action: 'put', packet }, source);
}

export function check(result, packet, expected) {
  assert.equal(result.state, expected);
  assert.ok(result.box === packet.box && result.mid === packet.mid && result.digest === hashMail(packet));
  assert.equal(result.until, expected === 'missing' ? null : packet.at + lifetime);
  if (expected !== 'taken') assert.ok(result.proof === null);
}
