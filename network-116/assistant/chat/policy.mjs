import { isDeepStrictEqual as same } from 'node:util';
import { isOwner, pairId, verifyPost } from '../../core/index.mjs';
import { checkRoute } from '../../core/mail.mjs';
import { boundedCalls, createHistory, normalize, plain } from '../finder/index.mjs';
import { checkPair } from '../pair/index.mjs';

export function ensure(ok, code = 'INVALID_INPUT') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
export const live = session => ['waiting', 'offered', 'accepted'].includes(session.phase);
export const terminal = kind => kind === 'reject' || kind === 'stop';

export function text(value, limit) {
  ensure(typeof value === 'string' && value.length <= limit && value.isWellFormed()
    && value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= limit);
  return value;
}

export function basisOf(record) {
  const { owner, id, version } = record.body;
  return { owner, id, version, signature: record.signature };
}

function activePost(body, pair) {
  ensure(body.action === 'publish' && body.pair === pair && body.contact !== false
    && (body.expiresAt === null || body.expiresAt > Date.now())
    && body.contact.until > Date.now(), 'INVALID_RECORD');
}

export function sources(office, local, remote) {
  const owner = office.owner;
  ensure(isOwner(owner) && local && typeof local.read === 'function');
  const { node, peer, pair } = local;
  ensure(typeof node === 'string' && URL.canParse(node) && new URL(node).origin === node);
  if (pair === undefined) ensure(peer === undefined && remote === undefined);
  else {
    ensure(pairId(node, peer) === pair);
    if (remote) ensure(remote.node === peer && remote.peer === node && remote.pair === pair
      && typeof remote.read === 'function');
  }
  const group = pair ?? node;
  const pins = [local, remote].filter(Boolean).map(channel => ({
    channel, node: channel.node, peer: channel.peer, key: channel.mailKey,
  }));
  const pinned = () => owner === office.owner && pins.every(pin =>
    pin.channel.node === pin.node && pin.channel.peer === pin.peer && pin.channel.pair === pair
      && pin.channel.mailKey === pin.key);
  const readers = pins.map(pin => boundedCalls(pin.channel, pin.node, pinned));
  const history = createHistory(pair);

  function route(input) {
    ensure(pinned(), 'UNAVAILABLE');
    const copy = checkRoute(input);
    for (const site of copy.sites) {
      ensure(site.node === node || site.node === peer, 'INVALID_RECORD');
      const pin = pins.find(item => item.node === site.node);
      if (pin) ensure(pin.key === site.key, 'INVALID_RECORD');
    }
    return copy;
  }

  function mine(candidate) {
    const checked = route(candidate);
    ensure(office.owns(checked) === true, 'INVALID_RECORD');
    return checked;
  }

  function original(record) {
    const body = verifyPost(record);
    activePost(body, pair);
    route(body.contact);
    return { body, signature: record.signature };
  }

  // An outgoing question (also a retry) requires a fresh, exact original from
  // every directory. A route in the candidate cannot choose a read location.
  async function confirmPost(basis, destination) {
    const key = { owner: basis.owner, id: basis.id };
    ensure(pinned(), 'UNAVAILABLE');
    let record;
    if (pair) {
      ensure(remote, 'UNAVAILABLE');
      const result = await checkPair({ local, remote }, key);
      ensure(result.confirmed && result.status === 'active', 'UNAVAILABLE');
      record = result.record;
    } else {
      const reply = await readers[0]('read', key, Infinity);
      ensure(plain(reply, ['scope', 'record', 'status']) && reply.scope === 'local', 'UNAVAILABLE');
      const item = history.observe(reply.record, key);
      ensure(reply.status === 'active' && item, 'INVALID_RECORD');
      record = item.record;
    }
    const current = original(record);
    ensure(same(basisOf(current), basis) && same(current.body.contact, destination), 'INVALID_RECORD');
  }

  // A question already in the owner's mailbox may outlive one directory.
  // One exact original plus the owner's own lease suffices. A known newer
  // revision, withdrawal or conflict always wins over an older mirror.
  async function ownPost(basis, box) {
    ensure(basis.owner === owner, 'INVALID_RECORD');
    const key = { owner, id: basis.id };
    const replies = await Promise.all(readers.map(call => call('read', { ...key }, Infinity)));
    let found;
    let absent = false;
    for (const result of replies) {
      if (!plain(result, ['scope', 'status', 'record']) || result.scope !== 'local') {
        absent = true;
        continue;
      }
      if (result.status === 'missing') continue;
      ensure(result.status !== 'expired' && result.status !== 'conflict', 'INVALID_RECORD');
      const item = history.inspect(result.record, key);
      if (!item) {
        absent = true;
        continue;
      }
      const { body } = item.record;
      ensure(body.action === 'publish' && body.version <= basis.version, 'INVALID_RECORD');
      if (body.version !== basis.version) continue;
      ensure(result.status === 'active' && same(basisOf(item.record), basis), 'INVALID_RECORD');
      activePost(body, pair);
      ensure(body.contact.box === box, 'INVALID_RECORD');
      found = item;
    }
    ensure(found, absent ? 'UNAVAILABLE' : 'INVALID_RECORD');
    ensure(history.current(found), 'INVALID_RECORD');
    // A surviving mirror may not know about the owner's own withdrawal,
    // contact change or conflicting signature at the other site. The host
    // can inspect that journal even when the site itself is unavailable.
    let allowed;
    try {
      allowed = office.allowsPost(found.record, local);
    } catch {
      ensure(false, 'UNAVAILABLE');
    }
    ensure(allowed === true, allowed === false ? 'INVALID_RECORD' : 'UNAVAILABLE');
    return mine(found.record.body.contact);
  }

  return { owner, node, group, pinned, route, mine, original, confirmPost, ownPost };
}

const purpose = scope => normalize(scope.trim()).replace(/\s+/gu, ' ');

function declined(previous, body) {
  return same(previous.basis, body.basis) && purpose(previous.scope) === purpose(body.scope);
}

export function start(row, body, home, away, group) {
  const { owner, threads } = row.value;
  // A closed conversation denies the same purpose on the same signed post
  // even under new random identifiers. Expiry alone is not a rejection.
  ensure(!row.value.cancelled?.some(item => item.thread === body.thread
    || (body.to === owner && declined(item, body))), 'CONFLICT');
  ensure(!threads.some(t => t.thread === body.thread
    || (['rejected', 'stopped'].includes(t.phase) && declined(t.events[0].body, body))), 'CONFLICT');
  const open = threads.filter(live);
  ensure(!open.some(t => {
    const ask = t.events[0].body;
    return ask.from === body.from && ask.basis.id === body.basis.id
      && purpose(ask.scope) === purpose(body.scope);
  }), 'CONFLICT');
  ensure(open.length < 10, 'CAPACITY');
  ensure(body.until <= Math.min(home.until, away.until) && home.box !== away.box, 'INVALID_RECORD');
  const session = {
    thread: body.thread, group, home, away, until: body.until,
    phase: body.from === owner ? 'waiting' : 'offered', events: [],
  };
  threads.push(session);
  return session;
}

// Both directions use the same transition checks, including a second check
// when a public operation resumes after a host confirmation or network read.
export function transition(session, body, incoming) {
  const { kind, scope, at, basis, reply, until } = body;
  const ask = session.events[0].body;
  ensure(live(session) && session.until > Date.now() && at >= ask.at, 'CONFLICT');
  ensure(scope === ask.scope && same(basis, ask.basis) && body.thread === session.thread
    && same(reply, incoming ? session.away : session.home), 'INVALID_RECORD');
  if (kind === 'accept' || kind === 'reject') {
    ensure(session.phase === (incoming ? 'waiting' : 'offered'), 'CONFLICT');
    ensure(until <= session.until && (kind === 'accept' || until === session.until), 'INVALID_RECORD');
    session.phase = kind === 'accept' ? 'accepted' : 'rejected';
    session.until = until;
    session.acceptedAt = at;
  } else if (kind === 'stop') {
    // A stop signed before a shorter acceptance crossed in flight still ends it.
    ensure(until <= ask.until, 'INVALID_RECORD');
    session.phase = 'stopped';
  } else {
    ensure(kind === 'say' && session.phase === 'accepted' && at >= session.acceptedAt, 'CONFLICT');
    ensure(until === session.until, 'INVALID_RECORD');
  }
}
