import { checkRoute } from '../../core/mail.mjs';
import { isIPv4 } from 'node:net';
import { types, isDeepStrictEqual } from 'node:util';
import { isOwner, pairId, POST_SCHEMA, verifyPost } from '../../core/index.mjs';

export function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function check(ok, code = 'INVALID_INPUT') {
  if (!ok) fail(code);
}

// Read only ordinary JSON data, without coercions, getters or inherited defaults.
function fields(input, allowed) {
  check(input && typeof input === 'object' && !types.isProxy(input));
  const prototype = Object.getPrototypeOf(input);
  check(prototype === Object.prototype || prototype === null);
  for (const key of Reflect.ownKeys(input)) {
    const property = Object.getOwnPropertyDescriptor(input, key);
    check(allowed.includes(key) && property.enumerable && Object.hasOwn(property, 'value'));
  }
}

export function retryOption(options) {
  fields(options, ['retry']);
  if (!Object.hasOwn(options, 'retry')) return false;
  check(typeof options.retry === 'boolean');
  return options.retry;
}

const draftKeys = ['text', 'keywords', 'audience', 'expiresAt', 'contact'];
const limits = POST_SCHEMA.properties.body.oneOf.find(s => s.properties.action.const === 'publish').properties;

function text(input, limit) {
  check(typeof input === 'string' && input.length <= limit && input.isWellFormed()
    && input.trim() && Buffer.byteLength(input) <= limit);
  return input;
}

// Snapshot synchronously, before asking the host about identity or the network about a post.
export function copyDraft(input) {
  fields(input, draftKeys);
  check(draftKeys.every(key => Object.hasOwn(input, key)));
  const { keywords, audience, expiresAt } = input;
  check(audience === 'public');
  const contact = input.contact === false ? false : checkRoute(input.contact);
  if (contact) check(Number.isFinite(new Date(contact.until).getTime()));
  check(expiresAt === null || (Number.isSafeInteger(expiresAt) && expiresAt > 0
    && Number.isFinite(new Date(expiresAt).getTime())));
  check(!types.isProxy(keywords) && Array.isArray(keywords)
    && Object.getPrototypeOf(keywords) === Array.prototype
    && keywords.length <= limits.keywords.maxItems
    && Reflect.ownKeys(keywords).length === keywords.length + 1);
  const words = [];
  for (let i = 0; i < keywords.length; i++) {
    const item = Object.getOwnPropertyDescriptor(keywords, i);
    check(item?.enumerable && Object.hasOwn(item, 'value'));
    words.push(text(item.value, limits.keywords.items.maxLength));
  }
  return { text: text(input.text, limits.text.maxLength), keywords: words, audience, expiresAt, contact };
}

export function signed(record, owner, id, pair) {
  const body = verifyPost(record);
  check(body.owner === owner && body.id === id && body.pair === pair, 'INVALID_RECORD');
  return { body, signature: record.signature };
}

export function same(left, right) {
  return isDeepStrictEqual(left, right);
}

export function current(record, now = Date.now()) {
  return record.body.action === 'withdraw'
    || record.body.expiresAt === null || record.body.expiresAt > now;
}

export const confirmationWindow = 15 * 60_000;

export function deadline(start, draft, base) {
  return Math.min(start + confirmationWindow, draft?.expiresAt ?? Infinity,
    draft?.contact?.until ?? Infinity, base?.body.expiresAt ?? Infinity);
}

function localTime(value) {
  if (value === null) return 'No expiry';
  return new Date(value).toLocaleString('en-GB', {
    year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'longOffset',
  });
}

export function previewOf({ action, target, owner, id, version, draft, base, until }) {
  const { text, keywords, audience, expiresAt, contact } = draft ?? base.body;
  return {
    action, node: target.node, owner, id, version, createOwner: owner === null,
    ...(target.pair && {
      peer: target.peer, pair: target.pair,
      directoryNotice: 'Only the selected directory receives this submission. The two sites can sync public posts. '
        + 'Reading the post back here does not confirm receipt at the other site.',
    }),
    operation: { publish: 'Publish a new post', edit: 'Edit this post', withdraw: 'Withdraw this post' }[action],
    address: owner ?? 'Your assistant will create and manage a new address after you approve.',
    text, keywords, audience, expiresAt, contact,
    visibility: contact
      ? 'Public across the network, including the mailbox route. Only a first question is allowed. '
        + 'Further conversation requires separate consent.'
      : 'Public across the network. Display only. No contact allowed.',
    ...(contact && { contactUntilLocal: localTime(contact.until) }),
    expiresAtLocal: localTime(expiresAt),
    original: base ? { ...base.body, expiresAtLocal: localTime(base.body.expiresAt) } : null,
    retryUntil: until,
    retryUntilLocal: localTime(until),
    retryPolicy: 'You can request one resend of the exact signed record only if the write did not take effect '
      + 'and the previous state still matches.',
  };
}

// A read gives evidence only for the original key on this exact target.
export function destination(channel) {
  const { node, peer, pair, read, submit, mailKey } = channel;
  const paired = 'peer' in channel || 'pair' in channel;
  if (paired) check(pairId(node, peer) === pair);
  check(typeof node === 'string' && node.length <= 1024 && URL.canParse(node));
  const url = new URL(node);
  const local = ['localhost', '[::1]'].includes(url.hostname)
    || (isIPv4(url.hostname) && url.hostname.startsWith('127.'));
  check(url.origin === node && url.port !== '0'
    && (url.protocol === 'https:' || (local && url.protocol === 'http:')));
  const available = typeof read === 'function' && typeof submit === 'function';

  function pinned() {
    check(channel.node === node && channel.read === read && channel.submit === submit
      && channel.peer === peer && channel.pair === pair
      && ('peer' in channel) === paired && ('pair' in channel) === paired, 'TARGET_CHANGED');
  }

  function permits(route) {
    pinned();
    return route.sites.every(site => site.node === node
      ? site.key === mailKey && channel.mailKey === mailKey
      : site.node === peer);
  }

  async function inspect(owner, id) {
    pinned();
    let reply;
    try {
      reply = await read.call(channel, { owner, id });
    } catch {
      return { status: 'unknown' };
    }
    pinned();
    try {
      check(reply.scope === 'local');
      const { status } = reply;
      if (['missing', 'conflict', 'expired'].includes(status)) {
        check(reply.record === null);
        return { status };
      }
      const record = signed(reply.record, owner, id, pair);
      check(status === (record.body.action === 'publish' ? 'active' : 'withdrawn'));
      if (!current(record)) return { status: 'expired' };
      return { status, record };
    } catch {
      return { status: 'unknown' };
    }
  }

  async function send(record) {
    pinned();
    check(record.body.pair === pair, 'INVALID_RECORD');
    let response;
    try {
      response = await submit.call(channel, structuredClone(record));
    } catch (error) {
      return error?.code === 'CONFLICT' ? 'conflict' : 'unknown';
    }
    pinned();
    const { action, owner, id, version } = record.body;
    if (response?.scope !== 'local' || response.owner !== owner || response.id !== id
        || response.version !== version
        || response.status !== (action === 'publish' ? 'stored' : 'withdrawn')) return 'unknown';
    return 'acknowledged';
  }

  return { node, peer, pair, available, pinned, permits, inspect, send };
}

export async function identity(host) {
  const identity = await host.identity();
  if (identity?.state === 'new' && !Object.hasOwn(identity, 'owner')) return null;
  check(identity?.state === 'ready' && isOwner(identity.owner), 'IDENTITY_UNKNOWN');
  return identity.owner;
}
