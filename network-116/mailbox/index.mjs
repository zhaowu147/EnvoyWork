import { createHmac, randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { checkMail, hashMail, signReceipt } from '../core/mail.mjs';
import { execute, sweep } from './messages.mjs';
import { ensure, openStore, protect } from './store.mjs';

const maintenanceMs = 15_000;
const catchUpMs = 250;
const sourcesPerAction = 4096;
const rates = { reserve: 60, put: 240, status: 600, pull: 240, cleanup: 1024 };

// A busy delivery source cannot consume the separate collection/cleanup
// allowances. Source identifiers never enter the database or receipts.
function createLimiter() {
  const key = randomBytes(32);
  const buckets = new Map();
  let window = 0;
  return function charge(source, action, now) {
    const minute = Math.floor(now / 60_000);
    if (minute > window) {
      buckets.clear();
      window = minute;
    }
    const kind = action === 'ack' || action === 'discard' ? 'cleanup' : action;
    if (!buckets.has(kind)) buckets.set(kind, new Map());
    const group = buckets.get(kind);
    const id = createHmac('sha256', key).update(source).digest('base64url');
    const used = group.get(id) ?? 0;
    ensure((used || group.size < sourcesPerAction) && used < rates[kind], 'CAPACITY');
    group.set(id, used + 1);
  };
}

function parse(input) {
  try {
    return checkMail(input);
  } catch (error) {
    ensure(false, error?.code === 'INVALID_RECORD' ? 'INVALID_RECORD' : 'INVALID_INPUT');
  }
}

export function openMailbox(options) {
  return protect(() => {
    ensure(options && typeof options === 'object' && !types.isProxy(options)
      && [Object.prototype, null].includes(Object.getPrototypeOf(options))
      && Reflect.ownKeys(options).every(key => ['path', 'existing', 'heldLimit'].includes(key)), 'INVALID_INPUT');
    const path = Object.getOwnPropertyDescriptor(options, 'path')?.value;
    const existing = Object.getOwnPropertyDescriptor(options, 'existing');
    const limit = Object.getOwnPropertyDescriptor(options, 'heldLimit');
    const heldLimit = limit ? limit.value : 1024;
    ensure(typeof path === 'string' && (!existing || typeof existing.value === 'boolean'), 'INVALID_INPUT');
    ensure(heldLimit === 1024 || heldLimit === 4096, 'INVALID_INPUT');
    const charge = createLimiter();
    const store = openStore(path, existing?.value ?? false);
    let timer;
    function schedule(pending) {
      timer = setTimeout(maintain, pending ? catchUpMs : maintenanceMs);
      timer.unref();
    }

    function maintain() {
      let pending = false;
      try {
        pending = store.transaction(sweep);
      } catch {
        // Retry next tick. Every request also performs maintenance and
        // checks the deadline, even when a previous cleanup was blocked.
      }
      schedule(pending);
    }

    try {
      schedule(store.transaction(sweep));
    } catch (error) {
      store.close();
      throw error;
    }

    function handle(input, source) {
      return protect(() => {
        ensure(typeof source === 'string' && source.length <= 256 && source.isWellFormed()
          && source.trim() && !source.includes('\0') && Buffer.byteLength(source) <= 256, 'INVALID_INPUT');
        const checked = parse(input);
        const request = hashMail(checked);
        const cleanup = (sql, now) => sweep(sql, now, checked.packet, heldLimit);
        return store.transaction(cleanup, (sql, now, { key, privateKey }) => {
          charge(source, checked.body?.action ?? checked.action, now);
          const result = execute(sql, checked, key, now, request, heldLimit);
          return signReceipt({ key, request, at: now, result }, privateKey);
        });
      });
    }

    function usage() {
      return protect(() => ({ ...store.usage(), heldLimit }));
    }

    function close() {
      clearTimeout(timer);
      protect(store.close);
    }
    return Object.freeze({ key: store.key, handle, usage, close });
  });
}
