// Portable posts are an independent HTTP interface. The regular manifest
// and MCP tool names keep their legacy signature and verification rules.
import { verifyPortable, verifyPortableItem } from '../core/portable.mjs';
import { checkedRead, fields, searchIndex } from './actions.mjs';
import { createChanges } from './changes.mjs';
import { meshIssuer } from './site.mjs';
import { fail, send } from './wire.mjs';

export const portableChangesPath = '/v11/changes';
export const portableRoutes = new Map([
  ['/v11/info', 'portableInfo'],
  ['/v11/read', 'portableRead'],
  ['/v11/search', 'portableSearch'],
  ['/v11/submit', 'portableSubmit'],
  [portableChangesPath, 'portableChanges'],
]);

export function createPortable(config, origin, directory, mesh, mailKey) {
  if (config === undefined) return;
  const index = config?.index;
  let issue;
  let cached;
  try {
    if (!fields(config, ['index', 'neighbors']) || !index || index === directory
        || index.key === mesh?.index.key || index.key === mailKey
        || typeof index.read !== 'function' || typeof index.submit !== 'function') {
      throw new TypeError();
    }
    // No peer or mailbox on this card, even on a site offering both.
    issue = meshIssuer(config, origin);
    info();
  } catch {
    throw new TypeError('INVALID_PORTABLE');
  }

  function info() {
    const now = Date.now();
    const body = cached?.portable.card.body;
    if (!body || now < body.at || now >= body.until) {
      try {
        cached = { network: 'EnvoyWork', version: '116', node: origin, portable: issue(now) };
      } catch {
        fail('UNAVAILABLE');
      }
    }
    return cached;
  }

  function submit(record) {
    const body = verifyPortable(record);
    const { owner, id, version, status } = index.submit(record);
    if (owner !== body.owner || id !== body.id || version !== body.version
        || status !== (body.action === 'withdraw' ? 'withdrawn' : 'stored')) fail('UNAVAILABLE');
    return { status, owner, id, version };
  }

  function read(key) {
    return checkedRead(index.read({ ...key }), key, undefined, verifyPortable);
  }

  function search(query) {
    return { scope: 'local', ...searchIndex(index, query, verifyPortable) };
  }

  const changes = createChanges(index, undefined, { verifyItem: verifyPortableItem, reason: 'portableChanges' });
  return { info, submit, read, search, changes };
}

// A page may take long enough to validate and encode that its first record
// has expired. Fail the whole response without disclosing stale text.
export function sendPortable(res, data) {
  const json = JSON.stringify(data);
  const now = Date.now();
  function expired(record) {
    const until = record?.body.expiresAt;
    return until != null && until <= now;
  }
  if (expired(data.record) || data.records?.some(expired) || data.items?.some(item => expired(item.record))
      || data.portable?.card.body.until <= now) fail('UNAVAILABLE');
  send(res, 200, json);
}
