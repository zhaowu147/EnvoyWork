// Trade 3.5 uses the original event numbers. Nothing here renumbers a filtered view.
import { check, reservedCount, revision } from './database.mjs';

const MiB = 1024 ** 2;
const held = (sql, space) => Boolean(sql('SELECT 1 FROM reservations WHERE space=?').get(space));
const providerBytes = sql => sql('SELECT bytes FROM provider').get().bytes;

function capacity(db, row) {
  const { sql } = db;
  const reserved = held(sql, row.space);
  const others = reservedCount(sql) - Number(reserved);
  const providerBytesLeft = 4096 * MiB - providerBytes(sql) - others * MiB;
  const spaceBytesLeft = 64 * MiB - row.bytes;
  const eventsLeft = Math.max(0, 4096 - row.seq);
  check(providerBytesLeft >= 0 && spaceBytesLeft >= 0);
  const canFund = !reserved && eventsLeft >= 3 && spaceBytesLeft >= MiB
    && providerBytesLeft >= MiB && db.canReserve();
  return { eventsLeft, spaceBytesLeft, providerBytesLeft, reserved, canFund };
}

export function reserveUpload(db, row) {
  check(capacity(db, row).canFund, 'LIMIT');
  db.sql('INSERT INTO reservations(space) VALUES(?)').run(row.space);
}

// Called within the write transaction. Any later failure rolls back the deletion too.
export function claimUpload(sql, row, { actor, as, action }) {
  if (!held(sql, row.space)) return false;
  const pendingFund = sql("SELECT json_extract(snapshot,'$.phase') AS phase FROM deals WHERE space=?")
    .get(row.space).phase === 'negotiation';
  const seller = row.role === 'seller' ? row.creator : row.peer;
  if (!pendingFund && action.op === 'put' && actor === seller && actor === as) {
    sql('DELETE FROM reservations WHERE space=?').run(row.space);
    return true;
  }
  check(row.seq + 1 + Number(pendingFund) < 4096, 'LIMIT');
  return false;
}

export function checkUpload(sql, row, size) {
  check(row.bytes + size + Number(held(sql, row.space)) * MiB <= 64 * MiB, 'LIMIT');
  check(providerBytes(sql) + size + reservedCount(sql) * MiB <= 4096 * MiB, 'LIMIT');
}

function event(row) {
  return { ...row, data: JSON.parse(row.data) };
}

export function recent(db, row, before, applicants, now) {
  const rows = db.sql(`SELECT seq,at,actor,principal AS "as",op,data FROM events
    WHERE space=? AND seq<? AND (? OR op!='request' OR actor=?) ORDER BY seq DESC LIMIT 21`)
    .all(row.space, before || Number.MAX_SAFE_INTEGER, Number(applicants), row.peer);
  const more = rows.length > 20;
  if (more) rows.pop();
  const events = rows.reverse().map(event);
  return { events, next: more ? events[0].seq : null, now, capacity: capacity(db, row) };
}

export function refer(sql, row, action, applicants) {
  const seqs = new Set(action.seqs);
  for (const { file, version, digest } of action.files) {
    const stored = revision(sql, row.space, file, version);
    check(stored.meta.digest === digest, 'CONFLICT');
    seqs.add(stored.seq);
  }
  const events = [];
  for (const seq of [...seqs].sort((a, b) => a - b)) {
    const entry = sql(`SELECT seq,at,actor,principal AS "as",op,data FROM events
      WHERE space=? AND seq=? AND (? OR op!='request' OR actor=?)`)
      .get(row.space, seq, Number(applicants), row.peer);
    check(entry, 'NOT_FOUND');
    events.push(event(entry));
  }
  return { events };
}

function activity(row, now) {
  const deal = row.snapshot && JSON.parse(row.snapshot);
  const step = (step, who = null) => ({ at: row.at, phase: deal?.phase ?? null, step, who });
  if (row.state === 'closed') return step('closed');
  if (!deal) return step('invitation');
  const { buyer, seller, approved, pending, cancellation, dispute, paused } = deal;
  const other = actor => actor === buyer ? 'seller' : 'buyer';
  if (deal.settlement) return step('finished');
  if (pending) return step('pending', 'both');
  if (deal.phase === 'negotiation') {
    if (!deal.offer) return step('negotiation', 'both');
    if (approved.length < 2) return step('approval', approved.length ? other(approved[0]) : 'both');
    return step('funding', 'buyer');
  }
  if (dispute && !dispute.retracted) {
    if (dispute.ruling) return step('execution', 'both');
    if (dispute.answer || now >= dispute.answerDue) return step('decision', 'arbitrator');
    return step('answer', other(dispute.actor));
  }
  if (cancellation) return step('refund', other(cancellation.actor));
  if (paused.length) return step('paused', paused.length > 1 ? 'both' : paused[0] === seller ? 'seller' : 'buyer');
  if (!deal.delivery) return step('delivery', 'seller');
  return step(deal.accepted ? 'release' : 'acceptance', 'buyer');
}

// Only the creator can list a waiting invitation. After admission the latest event
// is at least the admission itself, so a hidden application can never set its time.
export function addActivity(sql, spaces, now) {
  if (!spaces.length) return;
  const page = sql(`SELECT s.space,s.state,e.at,d.snapshot FROM json_each(?) k
    CROSS JOIN spaces s ON s.space=k.value
    CROSS JOIN events e ON e.space=s.space AND e.seq=s.seq LEFT JOIN deals d ON d.space=s.space`)
    .all(JSON.stringify(spaces.map(row => row.space)));
  check(page.length === spaces.length);
  const bySpace = new Map(page.map(row => [row.space, activity(row, now)]));
  for (const row of spaces) row.activity = bySpace.get(row.space);
}
