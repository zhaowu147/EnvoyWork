// Local consent and delivery. Only the authorized office ever signs, opens
// or transports a packet. Runtime siblings: policy.mjs and journal.mjs.
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual as same } from 'node:util';
import { isOwner } from '../../core/index.mjs';
import { checkPacket, hashMail, mailId } from '../../core/mail.mjs';
import { plain } from '../finder/index.mjs';
import { journal } from './journal.mjs';
import { basisOf, ensure, sources, start, terminal, text, transition } from './policy.mjs';

const retention = 30 * 86_400_000;
const safe = new Set(['INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT', 'CAPACITY', 'UNAVAILABLE', 'UNSUPPORTED']);
const polling = new WeakSet();
const inFlight = new WeakMap();

function result(body, status, copies = 0) {
  return { status, thread: body.thread, mid: body.mid, copies };
}

function fresh(body) {
  const now = Date.now();
  return body.until > Math.max(now, body.at) && now - body.at <= 120_000 && body.at <= now + 30_000;
}

function validUntil(until) {
  ensure(Number.isSafeInteger(until) && until > 0);
  return until;
}

async function consent(authorize, preview) {
  if (typeof authorize !== 'function') return false;
  const shown = structuredClone(preview);
  let timer;
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, 30_000, false);
      timer.unref?.();
    });
    const answer = await Promise.race([authorize(shown), timeout]);
    return answer === true && same(preview, shown);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createChat(options) {
  ensure(plain(options, ['office', 'local', 'remote', 'authorize'], ['office', 'local']));
  const { office, local, remote, authorize } = options;
  ensure(office && ['get', 'put', 'route', 'owns', 'prepare', 'open', 'send', 'status', 'pull', 'ack']
    .every(method => typeof office[method] === 'function'));
  const site = sources(office, local, remote);
  const { owner, group } = site;
  const book = journal(office, owner);

  function permitted(row, session) {
    ensure(!row.value.blocked && session.group === group, 'CONFLICT');
    site.route(session.away);
    site.mine(session.home);
  }

  async function delivery(method, session, event) {
    const { body, packet } = event;
    try {
      const route = site.route(session.away);
      const proof = await office[method](packet, route);
      if (site.pinned() && ['stored', 'taken'].includes(proof.status)
          && Number.isInteger(proof.copies) && proof.copies > 0 && proof.copies <= route.sites.length) {
        return result(body, proof.status, proof.copies);
      }
    } catch {
      // Failure after the local commit proves nothing about either mailbox.
    }
    return result(body, 'unknown');
  }

  async function transmit(row, session, body) {
    const action = body.kind;
    permitted(row, session);
    const preview = { action, ...body, route: session.away };
    if (!await consent(authorize, preview)) return result(body, 'denied');
    if (action === 'ask') await site.confirmPost(body.basis, session.away);
    if (action === 'accept') {
      const home = await site.ownPost(body.basis, session.home.box);
      ensure(same(home, session.home), 'INVALID_RECORD');
    }
    if (!fresh(body)) return result(body, 'expired');
    permitted(row, session);
    // Consent may have overlapped a stop, another first question or a block.
    // Discard a stale preview before signing. The final CAS also covers races
    // with a second process between this check and the commit.
    ensure((office.get(row.id)?.revision ?? 0) === row.revision, 'CONFLICT');
    const packet = checkPacket(office.prepare(body, session.away));
    ensure(packet.mid === body.mid && packet.at === body.at && packet.box === session.away.box,
      'INVALID_RECORD');
    const event = { body, packet };
    session.events.push(event);
    book.save(row, event);
    return delivery('send', session, event);
  }

  async function ask(input) {
    ensure(plain(input, ['record', 'text', 'scope', 'until']));
    const record = site.original(input.record);
    const basis = basisOf(record);
    const row = book.peerRow(basis.owner);
    const reply = office.route();
    ensure(reply, 'UNSUPPORTED');
    const home = site.mine(reply);
    const away = record.body.contact;
    const body = {
      kind: 'ask', from: owner, to: basis.owner, thread: mailId(), mid: mailId(), at: Date.now(),
      basis, scope: text(input.scope, 256), until: validUntil(input.until), text: text(input.text, 4096),
      reply: home,
    };
    if (!fresh(body)) return result(body, 'expired');
    const session = start(row, body, home, away, group);
    permitted(row, session);
    if (typeof authorize !== 'function') return result(body, 'denied');
    await site.confirmPost(basis, away);
    return transmit(row, session, body);
  }

  async function reply(kind, input) {
    const fields = kind === 'accept' ? ['thread', 'text', 'until'] : ['thread', 'text'];
    ensure(plain(input, fields, terminal(kind) ? ['thread'] : fields));
    const emptyNote = terminal(kind) && (!Object.hasOwn(input, 'text') || input.text === '');
    const { row, session } = book.thread(input.thread);
    const first = session.events[0].body;
    const body = {
      kind, from: owner, to: row.value.peer, thread: session.thread, mid: mailId(),
      at: Math.max(Date.now(), session.acceptedAt ?? first.at), basis: first.basis,
      scope: first.scope, until: kind === 'accept' ? validUntil(input.until) : session.until,
      text: emptyNote ? '' : text(input.text, 4096), reply: session.home,
    };
    if (!fresh(body) || session.phase === 'expired') return result(body, 'expired');
    transition(session, body, false);
    return transmit(row, session, body);
  }

  async function block(peer) {
    ensure(isOwner(peer) && peer !== owner);
    if (!await consent(authorize, { action: 'block', owner: peer })) return { status: 'denied' };
    const row = book.peerRow(peer);
    if (!row.value.blocked) {
      row.value.blocked = true;
      book.save(row);
    }
    return { status: 'blocked' };
  }

  async function status(mid) {
    const { session, sent } = book.outgoing(mid);
    ensure(session.group === group, 'CONFLICT');
    return delivery('status', session, sent);
  }

  function canRetry(row, session, sent) {
    const { body } = sent;
    const expected = { ask: 'waiting', accept: 'accepted', say: 'accepted', reject: 'rejected', stop: 'stopped' };
    return !row.value.blocked && session.group === group && session.phase === expected[body.kind]
      && fresh(body) && session.until > Date.now();
  }

  async function retry(mid) {
    const observed = await status(mid);
    if (observed.status !== 'unknown') return observed;
    const { row, session, sent } = book.outgoing(mid);
    const { body } = sent;
    if (!fresh(body)) return result(body, 'expired');
    if (!canRetry(row, session, sent)) return result(body, 'denied');
    permitted(row, session);
    const preview = { action: 'retry', ...body, route: session.away };
    if (!await consent(authorize, preview)) return result(body, 'denied');
    if (body.kind === 'ask') await site.confirmPost(body.basis, session.away);
    if (office.get(row.id)?.revision !== row.revision || !canRetry(row, session, sent)) {
      return result(body, 'denied');
    }
    permitted(row, session);
    return delivery('send', session, sent);
  }

  async function history(thread) {
    const { session } = book.thread(thread);
    return session.events.map(event => event.body);
  }

  // The office already decrypted, authenticated the sender and compared the
  // inner and outer identifiers. The application still has to prove consent.
  async function ingest(packet, body) {
    const { from, to, mid, thread, kind, basis, at, until } = body;
    const now = Date.now();
    if (to !== owner || from === owner || body.mid !== packet.mid || at !== packet.at
        || at > now + 30_000 || at + retention <= now) return 'discard';
    const row = book.peerRow(from);
    const digest = hashMail(packet);
    for (const previous of row.value.threads) {
      const duplicate = previous.events.find(event => event.body.mid === mid);
      if (duplicate) return duplicate.digest === digest ? 'duplicate' : 'discard';
    }
    if (row.value.blocked || until <= now || until <= at || until > body.reply.until) return 'discard';

    let session = row.value.threads.find(item => item.thread === thread);
    try {
      const away = site.route(body.reply);
      if (!session && (kind === 'ask' || kind === 'stop')) {
        if (basis.owner !== owner || row.value.cancelled?.some(item => item.thread === thread)) return 'discard';
        const home = await site.ownPost(basis, packet.box);
        if (kind === 'stop') {
          // An unbound stop cannot become a conversation. Retain only a local
          // veto for this sender/thread in case the original ask arrives later.
          const cancelled = row.value.cancelled ??= [];
          ensure(cancelled.length < 128, 'CAPACITY');
          cancelled.push({ thread, basis, scope: body.scope });
        } else {
          session = start(row, body, home, away, group);
        }
      } else {
        if (!session || session.home.box !== packet.box || kind === 'ask') return 'discard';
        permitted(row, session);
        transition(session, body, true);
      }
    } catch (error) {
      if (['INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT'].includes(error?.code)) return 'discard';
      throw error;
    }
    // A failed or competing CAS is not a rejection. Do not clear the packet.
    if (!session) {
      book.save(row);
      return 'discard';
    }
    if (until <= Date.now()) return 'discard';
    const event = { body, digest };
    session.events.push(event);
    book.save(row, event);
    return 'saved';
  }

  async function collect() {
    const deadline = performance.now() + 12_000;
    const { available, total, packets } = await office.pull();
    ensure(Number.isInteger(total) && total >= 1 && total <= 2 && Number.isInteger(available)
      && available >= 0 && available <= total && Array.isArray(packets)
      && packets.length <= available * 8, 'UNAVAILABLE');
    const letters = [];
    const opened = [];
    // pull merges copies and has no per-site continuation bit. Eight distinct
    // envelopes can fill a site even when all eight must be discarded here.
    const more = packets.length >= 8;
    let partial = available < total || more;
    for (const packet of packets) {
      try {
        opened.push({ packet, body: office.open(packet) });
      } catch (error) {
        if (['INVALID_INPUT', 'INVALID_RECORD'].includes(error?.code)) opened.push({ packet });
        else partial = true;
      }
    }

    // Stops may arrive via a different copy before earlier packets. Process
    // them first. A same-batch reply may only follow a verified acceptance.
    const order = { stop: 0, reject: 0, ask: 1, accept: 2, say: 3 };
    opened.sort((a, b) => (order[a.body?.kind] ?? 4) - (order[b.body?.kind] ?? 4));
    for (const { packet, body } of opened) {
      if (performance.now() >= deadline) {
        partial = true;
        break;
      }
      try {
        const outcome = body ? await ingest(packet, body) : 'discard';
        if (outcome === 'saved') letters.push(body);
        const cleanup = await office.ack(packet, outcome === 'discard');
        if (cleanup && cleanup.available < cleanup.total) partial = true;
      } catch {
        partial = true;
      }
    }
    let status = letters.length ? 'received' : 'empty';
    if (partial) status = available === 0 ? 'unavailable' : 'partial';
    return { status, letters, available, total, more };
  }

  async function receive() {
    ensure(!polling.has(office), 'CONFLICT');
    polling.add(office);
    try {
      return await collect();
    } finally {
      polling.delete(office);
    }
  }

  // Keep untrusted diagnostics and packet data out of public errors.
  function operation(fn) {
    return async input => {
      const count = inFlight.get(office) ?? 0;
      ensure(count < 4, 'CAPACITY');
      inFlight.set(office, count + 1);
      try {
        ensure(site.pinned(), 'UNAVAILABLE');
        return await fn(input);
      } catch (error) {
        ensure(false, safe.has(error?.code) ? error.code : 'UNAVAILABLE');
      } finally {
        inFlight.set(office, inFlight.get(office) - 1);
      }
    };
  }

  return Object.freeze({
    ask: operation(ask),
    accept: operation(input => reply('accept', input)),
    say: operation(input => reply('say', input)),
    reject: operation(input => reply('reject', input)),
    stop: operation(input => reply('stop', input)),
    block: operation(block), status: operation(status), retry: operation(retry),
    receive: operation(receive), history: operation(history),
  });
}
