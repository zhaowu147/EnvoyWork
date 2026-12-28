// Synchronous state transitions for one site. Only packets and box control
// messages cross this boundary. No original posts, sender identity or letters.
import { checkPacket, hashMail, verifyControl } from '../core/mail.mjs';
import { ensure, reserveSpace } from './store.mjs';

const retention = 30 * 24 * 60 * 60 * 1000;
const past = 120_000;
const future = 30_000;
const batch = 64;
const priorityBatch = 8;
const maxBoxes = 250_000;
const maxHeld = 4_000_000;
const maxBytes = 24 * 1024 ** 3;
const maxBoxPending = 256;
const maxBoxBytes = 2 * 1024 ** 2;
const maxBoxPerMinute = 32;
// Reserve cannot occupy the pull allowance, and neither can occupy the
// final allowance for confirmations and discards.
const controlLimits = { reserve: 32_768, pull: 65_536, ack: 98_304, discard: 98_304 };

function adjust(sql, box, held, pending, bytes) {
  const change = sql(`UPDATE leases SET held=held+?,pending=pending+?,bytes=bytes+?
    WHERE box=?`).run(held, pending, bytes, box);
  ensure(change.changes === 1);
  sql('UPDATE meter SET held=held+?,bytes=bytes+?').run(held, bytes);
  if (pending) sql('UPDATE temp.totals SET pending=pending+?').run(pending);
}

function release(sql, row) {
  adjust(sql, row.box, -1, row.size ? -1 : 0, -row.size);
}

// A backlog in another box must not occupy the entire expiry budget of
// a full recipient. Only look further when more than one global batch is due.
function sweepRecipient(sql, now, packet, heldLimit) {
  if (!sql('SELECT 1 FROM letters INDEXED BY deadline WHERE until<=? LIMIT 1 OFFSET ?').get(now, batch)) {
    return 0;
  }
  const lease = sql('SELECT held,pending,bytes FROM leases WHERE box=?').get(packet.box);
  if (!lease) return 0;
  const queueFull = lease.pending >= maxBoxPending
    || lease.bytes + Buffer.byteLength(JSON.stringify(packet)) > maxBoxBytes;
  if (!queueFull && lease.held < heldLimit) return 0;

  // Prefer pending packets for a byte/queue constraint. For identifier
  // pressure the existing UNIQUE(box,mid) index bounds work to one box.
  const source = queueFull
    ? "SELECT seq FROM letters INDEXED BY queue WHERE box=? AND state='stored' AND until<=? LIMIT ?"
    : 'SELECT seq FROM letters INDEXED BY sqlite_autoindex_letters_1 WHERE box=? AND until<=? LIMIT ?';
  const rows = sql(`DELETE FROM letters WHERE seq IN (${source}) RETURNING box,size`)
    .all(packet.box, now, priorityBatch);
  for (const row of rows) release(sql, row);
  return rows.length;
}

export function sweep(sql, now, packet, heldLimit) {
  const prioritized = packet ? sweepRecipient(sql, now, packet, heldLimit) : 0;
  const expired = sql(`DELETE FROM letters WHERE seq IN
    (SELECT seq FROM letters WHERE until<=? ORDER BY until LIMIT ?)
    RETURNING box,size`).all(now, batch - prioritized);
  for (const row of expired) release(sql, row);
  const boxes = sql(`DELETE FROM leases WHERE box IN
    (SELECT box FROM leases WHERE held=0 AND until<=? ORDER BY until LIMIT ?)`).run(now, batch);
  const controls = sql(`DELETE FROM controls WHERE (box,nonce) IN
    (SELECT box,nonce FROM controls WHERE until<=? ORDER BY until LIMIT ?)`).run(now, batch);
  sql('UPDATE meter SET clock=?,boxes=boxes-?,controls=controls-?')
    .run(now, boxes.changes, controls.changes);
  return expired.length + prioritized === batch || boxes.changes === batch || controls.changes === batch;
}

function fresh(at, now) {
  ensure(at >= now - past && at <= now + future, 'INVALID_RECORD');
}

function authorize(sql, body, key, now, request) {
  const { box, nonce, at, action } = body;
  ensure(body.key === key, 'INVALID_RECORD');
  fresh(at, now);
  const seen = sql('SELECT request FROM controls WHERE box=? AND nonce=?').get(box, nonce);
  if (seen) {
    // Repeating a signed pull must not expose the next batch. Other exact
    // retries only reconfirm the same lease or terminal state.
    ensure(seen.request === request && action !== 'pull', 'CONFLICT');
    return;
  }
  ensure(sql('SELECT controls FROM meter').get().controls < controlLimits[action], 'CAPACITY');
  sql('INSERT INTO controls VALUES(?,?,?,?)').run(box, nonce, request, at + past + 1);
  sql('UPDATE meter SET controls=controls+1').run();
}

function reserve(sql, { box, x, until, at }, now) {
  ensure(until > now && until > at, 'INVALID_RECORD');
  const lease = sql('SELECT x,until,held FROM leases WHERE box=?').get(box);
  if (!lease) {
    ensure(sql('SELECT boxes FROM meter').get().boxes < maxBoxes, 'CAPACITY');
    reserveSpace(sql);
    sql('INSERT INTO leases VALUES(?,?,?,0,0,0,0,0)').run(box, x, until);
    sql('UPDATE meter SET boxes=boxes+1').run();
    reserveSpace(sql);
  } else {
    ensure(lease.x === x || (lease.until <= now && !lease.held), 'CONFLICT');
    sql('UPDATE leases SET x=?,until=max(until,?) WHERE box=?').run(x, until, box);
  }
  return { state: 'reserved', box, x, until };
}

function packetOf(row) {
  const packet = checkPacket(JSON.parse(row.payload));
  ensure(packet.box === row.box && packet.mid === row.mid && packet.at + retention === row.until
    && row.size === Buffer.byteLength(row.payload) && hashMail(packet) === row.digest);
  return packet;
}

function pull(sql, box, now) {
  const rows = sql(`SELECT * FROM letters WHERE box=? AND state='stored' AND until>?
    ORDER BY until,seq LIMIT 8`).all(box, now);
  return { state: 'items', packets: rows.map(packetOf) };
}

function admit(sql, packet, digest, now, heldLimit) {
  const { box, mid, at } = packet;
  fresh(at, now);
  const lease = sql('SELECT * FROM leases WHERE box=?').get(box);
  ensure(lease && lease.until > now && lease.until > at, 'CONFLICT');
  const payload = JSON.stringify(packet);
  const size = Buffer.byteLength(payload);
  const minute = Math.floor(now / 60_000);
  const accepted = lease.window === minute ? lease.accepted + 1 : 1;
  ensure(accepted <= maxBoxPerMinute && lease.pending < maxBoxPending
    && lease.held < heldLimit && lease.bytes + size <= maxBoxBytes, 'CAPACITY');
  const total = sql('SELECT held,bytes FROM meter').get();
  ensure(total.held < maxHeld && total.bytes + size <= maxBytes, 'CAPACITY');
  reserveSpace(sql);
  const until = at + retention;
  sql(`INSERT INTO letters(box,mid,digest,until,state,size,payload)
    VALUES(?,?,?,?,'stored',?,?)`).run(box, mid, digest, until, size, payload);
  sql('UPDATE leases SET window=?,accepted=? WHERE box=?').run(minute, accepted, box);
  adjust(sql, box, 1, 1, size);
  reserveSpace(sql);
  return { state: 'stored', box, mid, digest, until, proof: null };
}

function storedProof(row, key) {
  const proof = JSON.parse(row.payload);
  const body = verifyControl(proof);
  ensure(body.action === 'ack' && body.key === key && body.box === row.box
    && body.mid === row.mid && body.digest === row.digest);
  return proof;
}

function message(sql, input, body, key, now, heldLimit) {
  const { action, packet } = body;
  const { box, mid } = packet ?? body;
  const digest = packet ? hashMail(packet) : body.digest;
  const row = sql('SELECT * FROM letters WHERE box=? AND mid=?').get(box, mid);
  if (!row || row.until <= now) {
    // A due row may still be waiting behind the bounded maintenance batch.
    if (row) {
      sql('DELETE FROM letters WHERE seq=?').run(row.seq);
      release(sql, row);
    }
    if (packet) return admit(sql, packet, digest, now, heldLimit);
    return { state: 'missing', box, mid, digest, until: null, proof: null };
  }
  ensure(digest === row.digest, 'CONFLICT');
  const result = { state: row.state, box, mid, digest, until: row.until, proof: null };
  if (row.state === 'taken') result.proof = storedProof(row, key);
  if (row.state !== 'stored') return result;
  if (action === 'ack' || action === 'discard') {
    result.state = action === 'ack' ? 'taken' : 'discarded';
    result.proof = action === 'ack' ? input : null;
    const proof = result.proof ? JSON.stringify(result.proof) : null;
    sql('UPDATE letters SET state=?,size=0,payload=? WHERE seq=?').run(result.state, proof, row.seq);
    adjust(sql, box, 0, -1, -row.size);
  } else {
    packetOf(row);
  }
  return result;
}

export function execute(sql, input, key, now, request, heldLimit) {
  const body = input.body ?? input;
  if (input.body) authorize(sql, body, key, now, request);
  if (body.action === 'reserve') return reserve(sql, body, now);
  if (body.action === 'pull') return pull(sql, body.box, now);
  return message(sql, input, body, key, now, heldLimit);
}
