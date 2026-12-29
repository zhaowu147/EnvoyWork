// The gateway passes the canonical result of verify(). Never pass raw wire data here.
import { isAddress } from '../protocol/verify.mjs';
import { check, connect, Failure, id, revision, separate, sha256 } from './database.mjs';
import { beginDeal, command, currentDeal, dispatch, isCommand, openLedger } from './deal.mjs';
import { addActivity, checkUpload, claimUpload, recent, refer } from './current.mjs';
import { caseAction, humanAction } from './dispute.mjs';

const day = 86_400_000;
const pageSize = 40;
const MiB = 1024 ** 2;
const writes = new Set(['create', 'request', 'admit', 'close', 'say', 'put', 'grant', 'revoke']);
const delegated = new Set(['history', 'recent', 'refer', 'get', 'say', 'put', 'receipt', 'deal']);
const allow = condition => check(condition, 'DENIED');
const expect = condition => check(condition, 'CONFLICT');
const limit = condition => check(condition, 'LIMIT');

function summary(row) {
  const { space, title, state, creator, role, peer, expires } = row;
  return { space, title: JSON.parse(title), state, creator, role, peer, expires };
}

function page(rows, key) {
  const more = rows.length > pageSize;
  if (more) rows.pop();
  return more ? rows.at(-1)[key] : null;
}

function logReview(sql, actor, space, action, now) {
  const { op, file, version, after, before } = action;
  const position = op === 'refer' ? JSON.stringify({ seqs: action.seqs, files: action.files }) : after ?? before;
  sql(`INSERT INTO reviews(at,actor,space,op,file,version,position)
       VALUES(?,?,?,?,?,?,?)`).run(now, actor, space, op, file ?? null, version ?? null,
    position === undefined ? null : String(position));
}

function list({ sql, single }, actor, review, assigned, action, now) {
  const { after } = action;
  let rows;
  if (assigned) {
    rows = sql(`SELECT s.* FROM referrals r JOIN spaces s ON s.space=r.space
      WHERE r.space>? ORDER BY r.space LIMIT ?`).all(after, pageSize + 1);
  } else if (review) {
    rows = sql('SELECT * FROM spaces WHERE peer IS NOT NULL AND space>? ORDER BY space LIMIT ?')
      .all(after, pageSize + 1);
  } else {
    rows = sql(`SELECT * FROM spaces WHERE creator=? AND space>?
           UNION ALL SELECT * FROM spaces WHERE peer=? AND space>? ORDER BY space LIMIT ?`)
      .all(actor, after, actor, after, pageSize + 1);
  }
  const next = page(rows, 'space');
  if (review || assigned) for (const row of rows) logReview(sql, actor, row.space, action, now);
  const spaces = rows.map(summary);
  if (single) addActivity(sql, spaces, now);
  return { spaces, next };
}

function history(sql, row, after, seeApplicants) {
  // Hide other applications in SQL before pagination, including for the peer's agents.
  const events = sql(`SELECT seq,at,actor,principal AS "as",op,data FROM events
    WHERE space=? AND seq>? AND (? OR op!='request' OR actor=?) ORDER BY seq LIMIT ?`)
    .all(row.space, after, Number(seeApplicants), row.peer, pageSize + 1);
  const next = page(events, 'seq');
  return { ...summary(row), events: events.map(event => ({ ...event, data: JSON.parse(event.data) })), next };
}

function audit(sql, space, after) {
  const entries = sql(`SELECT seq,at,actor,space,op,file,version,position FROM reviews
    WHERE space=? AND seq>? ORDER BY seq LIMIT ?`).all(space, after, pageSize + 1);
  const next = page(entries, 'seq');
  return { entries: entries.map(row => ({ ...row })), next };
}

function get(sql, { space, file, version }) {
  const { meta, bytes } = revision(sql, space, file, version);
  const { name, size, digest } = meta;
  return { file, version, name, size, digest, content: Buffer.from(bytes).toString('base64') };
}

function grantCheck(sql, row, actor, principal, now) {
  allow(row.state === 'open' && (principal === row.creator || principal === row.peer));
  const active = sql('SELECT until FROM grants WHERE space=? AND principal=? AND agent=?')
    .get(row.space, principal, actor);
  allow(active);
  check(active.until > now, 'EXPIRED');
}

function prior(sql, actor, rid) {
  return sql('SELECT principal,space,op,fingerprint,result FROM events WHERE actor=? AND rid=?')
    .get(actor, rid);
}

function receipt(sql, packet, row, now, assigned) {
  const { actor, as, action } = packet;
  const saved = prior(sql, actor, action.target);
  check(saved && saved.principal === as, 'NOT_FOUND');
  if (!row) {
    allow(actor === as && saved.op === 'create');
  } else {
    check(saved.space === row.space, 'NOT_FOUND');
    if (assigned) {
      allow(humanAction(saved.op));
      logReview(sql, actor, row.space, action, now);
    } else if (as !== row.creator && as !== row.peer) {
      allow(saved.op === 'request' && row.state === 'waiting' && row.expires > now);
    }
  }
  return JSON.parse(saved.result);
}

function invitation(row, now) {
  expect(row.state === 'waiting');
  check(now < row.expires, 'EXPIRED');
}

function create(sql, creator, { role, title }, now) {
  limit(sql('SELECT spaces FROM provider').get().spaces < 100_000);
  const space = id();
  const expires = now + day;
  // JSON escaping keeps embedded NULs in a participant's title intact in SQLite.
  sql(`INSERT INTO spaces(space,title,creator,role,state,expires)
       VALUES(?,?,?,?,'waiting',?)`).run(space, JSON.stringify(title), creator, role, expires);
  sql('UPDATE provider SET spaces=spaces+1').run();
  return { space, seq: 0, expires };
}

function put({ sql, single }, row, action, phase) {
  const { space, file, base, name, content } = action;
  const previous = sql('SELECT max(version) AS latest FROM revisions WHERE space=? AND file=?')
    .get(space, file).latest ?? 0;
  expect(base === previous);
  const bytes = Buffer.from(content, 'base64');
  const size = bytes.length;
  check(size > 0 && size <= MiB && bytes.toString('base64') === content, 'INVALID');
  const spaceLimit = phase === 'negotiation' ? 4 * MiB : 64 * MiB;
  limit(row.bytes + size <= spaceLimit);
  if (single) checkUpload(sql, row, size);
  else limit(sql('SELECT bytes FROM provider').get().bytes + size <= 4096 * MiB);
  const data = { file, base, name, version: base + 1, size, digest: sha256(bytes) };
  if (phase) data.phase = phase;
  sql('UPDATE provider SET bytes=bytes+?').run(size);
  sql('UPDATE spaces SET bytes=bytes+? WHERE space=?').run(size, space);
  return { data, bytes };
}

function transition(db, row, packet, now, reviewer) {
  const { sql, rules, ledger } = db;
  const { actor, as, action } = packet;
  const { space, op, ...data } = action;
  if (op === 'request') {
    invitation(row, now);
    allow(actor !== row.creator && action.creator === row.creator && action.rules === rules);
    expect(!sql("SELECT 1 FROM events WHERE space=? AND op='request' AND actor=?").get(space, actor));
    limit(sql("SELECT count(*) AS n FROM events WHERE space=? AND op='request'").get(space).n < 64);
  } else if (op === 'admit') {
    allow(actor === row.creator && action.candidate !== reviewer && action.candidate !== db.arbitrator);
    invitation(row, now);
    expect(sql("SELECT 1 FROM events WHERE space=? AND op='request' AND actor=?").get(space, action.candidate));
    sql("UPDATE spaces SET state='open',peer=? WHERE space=?").run(action.candidate, space);
    if (ledger) beginDeal(db, row, action.candidate);
  } else if (op !== 'create') {
    allow(as === row.creator || as === row.peer);
    const deal = ledger && row.peer ? currentDeal(db, row) : null;
    if (op === 'close') {
      expect(row.state !== 'closed');
      expect(!deal?.pending && deal?.phase !== 'funded');
      sql("UPDATE spaces SET state='closed' WHERE space=?").run(space);
      sql('DELETE FROM grants WHERE space=?').run(space);
    } else {
      expect(row.state === 'open');
      if (deal?.settlement) expect(op === 'revoke');
      if (op === 'put') return put(db, row, action, deal?.phase);
      if (op === 'grant') {
        const { agent, until } = action;
        allow(agent !== row.creator && agent !== row.peer && agent !== reviewer && agent !== db.arbitrator);
        if (db.arbitrator) expect(!deal.pending);
        check(until > now, 'EXPIRED');
        check(until <= now + 30 * day, 'INVALID');
        sql('DELETE FROM grants WHERE space=? AND principal=? AND until<=?').run(space, as, now);
        expect(!sql('SELECT 1 FROM grants WHERE space=? AND principal=? AND agent=?').get(space, as, agent));
        limit(sql('SELECT count(*) AS n FROM grants WHERE space=? AND principal=?').get(space, as).n < 32);
        sql('INSERT INTO grants VALUES(?,?,?,?)').run(space, as, agent, until);
      } else if (op === 'revoke') {
        allow(sql('DELETE FROM grants WHERE space=? AND principal=? AND agent=?')
          .run(space, as, action.agent).changes === 1);
      } else {
        check(op === 'say', 'INVALID');
      }
    }
  }
  return { data };
}

function write(db, packet, row, now, reviewer, fingerprint, startIntake) {
  const { sql } = db;
  const { action, actor, as, rid } = packet;
  const { op } = action;
  if (op === 'create') check(action.rules === db.rules, 'INVALID');
  const ordinary = op === 'offer' || (!isCommand(op) && op !== 'close' && op !== 'revoke');
  if (db.single && ordinary && row && op !== 'request') allow(as === row.creator || as === row.peer);
  const covered = db.single && ordinary && row && claimUpload(sql, row, packet);
  if ((ordinary && !covered) || op === 'fund') startIntake();
  if (op === 'create') row = create(sql, actor, action, now);
  const { space } = row;
  if (ordinary && !covered) limit(row.seq < 4096);
  const { data, bytes, send } = isCommand(op)
    ? command(db, row, packet, now)
    : transition(db, row, packet, now, reviewer);
  const seq = row.seq + 1;
  const result = { space, seq };
  if (op === 'create') result.expires = row.expires;
  if (op === 'put') Object.assign(result, { file: data.file, version: data.version, digest: data.digest });
  sql('UPDATE spaces SET seq=? WHERE space=?').run(seq, space);
  sql(`INSERT INTO events(space,seq,at,actor,principal,op,data,rid,fingerprint,result)
       VALUES(?,?,?,?,?,?,?,?,?,?)`).run(space, seq, now, actor, as, op, JSON.stringify(data),
    rid, fingerprint, JSON.stringify(result));
  if (bytes) {
    sql('INSERT INTO revisions(space,file,version,seq,content) VALUES(?,?,?,?,?)')
      .run(space, data.file, data.version, seq, bytes);
  }
  return send ? { result, send } : result;
}

function run(db, reviewer, packet, now, startIntake) {
  const { sql, rules, ledger } = db;
  const { actor, as, action, rid } = packet;
  const { op, space } = action;
  const review = actor === reviewer;
  const assigned = actor === db.arbitrator;
  if (['recent', 'refer', 'decide'].includes(op)) check(db.single, 'INVALID');
  if (db.single) check(!['mediate', 'respond', 'deposit', 'rule'].includes(op), 'INVALID');
  if (caseAction(op)) check(db.arbitrator, 'INVALID');
  if (isCommand(op) || op === 'deal') check(ledger, 'INVALID');
  if (assigned) {
    allow(actor === as && (humanAction(op) || ['list', 'history', 'recent', 'refer', 'get', 'deal', 'receipt'].includes(op)));
    if (op !== 'list') allow(space && sql('SELECT 1 FROM referrals WHERE space=?').get(space));
  } else if (review) {
    allow(as === reviewer && ['list', 'history', 'recent', 'refer', 'get', 'audit', 'deal'].includes(op));
  } else {
    allow(as !== reviewer && as !== db.arbitrator && op !== 'audit' && !humanAction(op));
  }
  if (actor !== as) allow(space && delegated.has(op));

  const row = space && sql('SELECT * FROM spaces WHERE space=?').get(space);
  if (space) check(row, 'NOT_FOUND');
  if (actor !== as) grantCheck(sql, row, actor, as, now);

  const saved = prior(sql, actor, rid);
  if (writes.has(op) || isCommand(op)) {
    // verify() uses a canonical field order. A new timestamp does not change the write.
    const fingerprint = sha256(JSON.stringify([as, action]));
    if (saved) {
      expect(saved.fingerprint === fingerprint);
      return JSON.parse(saved.result);
    }
    return write(db, packet, row, now, reviewer, fingerprint, startIntake);
  }
  expect(!saved);
  if (op === 'list') return list(db, actor, review, assigned, action, now);
  if (op === 'receipt') return receipt(sql, packet, row, now, assigned);
  if (op === 'preview') {
    invitation(row, now);
    return { space, creator: row.creator, role: row.role, expires: row.expires, rules };
  }

  const inspecting = review || assigned;
  if (inspecting) allow(row.peer !== null);
  else allow(as === row.creator || as === row.peer);
  let result;
  const applicants = inspecting || (as === row.creator && (!db.arbitrator || !row.peer));
  if (op === 'recent' || op === 'refer') {
    allow(row.peer !== null);
    result = op === 'recent'
      ? { ...summary(row), ...recent(db, row, action.before, applicants, now) }
      : refer(sql, row, action, applicants);
  } else if (op === 'history') result = history(sql, row, action.after, applicants);
  else if (op === 'deal') result = currentDeal(db, row);
  else if (op === 'get') result = get(sql, action);
  else if (op === 'audit') result = audit(sql, space, action.after);
  else throw new Failure('INVALID');
  // Read the audit page before recording its own access. Never leak a failed inspection.
  if (inspecting) logReview(sql, actor, space, action, now);
  return result;
}

export function openStore({ dir, reviewer, mode, escrowDir, arbitrator, rules } = {}) {
  check(isAddress(reviewer), 'INVALID');
  const simulation = escrowDir !== undefined;
  const single = rules === 'trade-3.5';
  check(rules === undefined || (single && simulation && isAddress(arbitrator)), 'INVALID');
  if (arbitrator !== undefined) check(simulation && isAddress(arbitrator) && arbitrator !== reviewer, 'INVALID');
  if (simulation) separate(dir, escrowDir, mode);
  const db = connect(dir, reviewer, mode, simulation, arbitrator, single);
  const { provider, transaction } = db;
  let escrow;
  if (simulation) {
    try {
      escrow = openLedger(db, escrowDir, mode);
      db.ledger = escrow.id;
    } catch (error) {
      try { db.close(); } catch {}
      throw error;
    }
  }
  let closed = false;
  return Object.freeze({
    provider,
    ...(simulation ? { ledger: db.ledger } : {}),
    ...(arbitrator ? { arbitrator } : {}),
    execute(packet) {
      check(!closed);
      check(packet?.v === 1 && packet.provider === provider && isAddress(packet.actor)
        && isAddress(packet.as) && packet.action && Number.isSafeInteger(packet.at), 'INVALID');
      const reply = transaction(startIntake => {
        const now = Date.now();
        check(Math.abs(packet.at - now) <= 300_000, 'EXPIRED');
        return run(db, reviewer, packet, now, startIntake);
      });
      if (!reply.send) return reply;
      dispatch(db, escrow, reply.send, packet.action.op === 'reconcile');
      return reply.result;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        try { escrow?.close(); } finally { db.close(); }
      } catch { throw new Failure('UNAVAILABLE'); }
    },
  });
}
