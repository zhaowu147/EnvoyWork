import { createOwner, signPost, verifyPost } from '../../../core/index.mjs';
import { createPublisher } from '../index.mjs';

export const draft = {
  text: '在京都经营过民宿，中日双语', keywords: ['民泊運営'],
  audience: 'public', expiresAt: null, contact: false,
};
export const edit = { ...draft, text: '在大阪经营过民宿，中日双语' };

export function error(code = 'UNAVAILABLE') {
  return Object.assign(new Error('private diagnostic'), { code });
}

export function memory() {
  const entries = new Map();
  let keys;
  const log = [];
  const host = {
    identity: () => keys ? { state: 'ready', owner: keys.owner } : { state: 'new' },
    ensureOwner() {
      log.push('ensure');
      keys ??= createOwner();
      return keys.owner;
    },
    sign(body) {
      log.push('sign');
      return signPost(body, keys.privateKey);
    },
    get(node, id) {
      return structuredClone(entries.get(node)?.get(id) ?? null);
    },
    put(node, id, revision, value) {
      const current = host.get(node, id);
      if (revision !== (current?.revision ?? 0)) throw error('CONFLICT');
      if (!entries.has(node)) entries.set(node, new Map());
      log.push('put');
      const slot = { revision: revision + 1, value };
      entries.get(node).set(id, structuredClone(slot));
      return structuredClone(slot);
    },
    list(node) {
      return [...(entries.get(node) ?? [])].map(([id, slot]) => ({ id, ...structuredClone(slot) }));
    },
  };
  return { host, log };
}

export function service(node = 'https://directory.test') {
  const posts = new Map();
  const submitted = [];
  const reads = [];
  const faults = {};
  const channel = {
    node,
    async read(key) {
      reads.push(structuredClone(key));
      if (faults.read) return faults.read(key);
      const record = posts.get(key.id);
      if (!record) return { scope: 'local', status: 'missing', record: null };
      const status = record.body.action === 'withdraw' ? 'withdrawn' : 'active';
      return { scope: 'local', status, record: structuredClone(record) };
    },
    async submit(record) {
      submitted.push(structuredClone(record));
      const { owner, id, version, action } = verifyPost(record);
      if (faults.before) await faults.before(record);
      posts.set(id, structuredClone(record));
      if (faults.after) return faults.after(record);
      return { scope: 'local', status: action === 'publish' ? 'stored' : 'withdrawn', owner, id, version };
    },
  };
  return { channel, posts, submitted, reads, faults };
}

export function fixture() {
  const local = memory();
  const remote = service();
  const publisher = (confirm = () => true, host = local.host) =>
    createPublisher({ channel: remote.channel, host, confirm });
  return { ...local, ...remote, publisher };
}
