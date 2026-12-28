// One CAS per correspondent is the authority for both directions, all threads,
// duplicate detection and blocking. The shared index contains no permissions.
import { isOwner } from '../../core/index.mjs';
import { hashMail } from '../../core/mail.mjs';
import { ensure, identifier, live } from './policy.mjs';

const indexName = 'chat_lookup_v1';
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const maxPayload = 896 * 1024;
const maxRow = 1024 * 1024;

export function journal(office, owner) {
  const rowId = peer => 'chat_' + hashMail([owner, peer]);

  function load(id, peer) {
    const stored = office.get(id);
    ensure(stored || peer, 'CONFLICT');
    const value = stored?.value ?? { owner, peer, blocked: false, threads: [] };
    ensure(value.owner === owner && isOwner(value.peer) && id === rowId(value.peer)
      && typeof value.blocked === 'boolean' && Array.isArray(value.threads), 'UNAVAILABLE');
    const row = { id, revision: stored?.revision ?? 0, value };
    let changed = false;
    for (const session of value.threads) {
      if (live(session) && session.until <= Date.now()) {
        session.phase = 'expired';
        changed = true;
      }
    }
    if (changed) save(row);
    return row;
  }

  function peerRow(peer) {
    ensure(isOwner(peer) && peer !== owner);
    return load(rowId(peer), peer);
  }

  function locate(key) {
    const id = office.get(indexName)?.value[key];
    ensure(typeof id === 'string', 'CONFLICT');
    return load(id);
  }

  function thread(thread) {
    ensure(identifier(thread));
    const row = locate('t_' + thread);
    const session = row.value.threads.find(item => item.thread === thread);
    ensure(session, 'CONFLICT');
    return { row, session };
  }

  function outgoing(mid) {
    ensure(identifier(mid));
    const row = locate('m_' + mid);
    for (const session of row.value.threads) {
      const sent = session.events.find(event => event.packet && event.body.mid === mid);
      if (sent) return { row, session, sent };
    }
    ensure(false, 'CONFLICT');
  }

  // Reserve lookup keys first. A crash before the peer CAS leaves at most an
  // unresolvable hint. Never return a result or transmit from an index entry.
  function reserve(id, keys, cap) {
    const index = office.get(indexName);
    const value = index?.value ?? {};
    let changed = false;
    for (const key of keys) {
      ensure(!Object.hasOwn(value, key) || value[key] === id, 'CONFLICT');
      if (!Object.hasOwn(value, key)) {
        value[key] = id;
        changed = true;
      }
    }
    if (!changed) return;
    ensure(bytes(value) <= cap, 'CAPACITY');
    office.put(indexName, index?.revision ?? 0, value);
  }

  function save(row, event) {
    const { id, revision, value } = row;
    const control = !event || ['reject', 'stop'].includes(event.body.kind);
    const cap = control ? maxRow : maxPayload;
    ensure(bytes(value) <= cap, 'CAPACITY');
    if (event) {
      const keys = ['t_' + event.body.thread];
      if (event.packet) keys.push('m_' + event.body.mid);
      reserve(id, keys, cap);
    }
    row.revision = office.put(id, revision, value).revision;
  }

  return { peerRow, thread, outgoing, save };
}
