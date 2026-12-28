// Like mailbox/measure.mjs, time the public store boundary separately from
// client work. No database writes or state changes outside the service API.
import assert from 'node:assert/strict';
import { hashMail, verifyControl, verifyReceipt } from '../../core/mail.mjs';
import { openMailbox } from '../../mailbox/index.mjs';
import { boxFor, cipherBytes, makeLetters, retention } from './letters.mjs';
import { elapsed, pages } from './measure.mjs';

function snapshot(path) {
  return pages(path, db => {
    const meter = db.prepare('SELECT held,bytes,boxes,controls FROM meter').get();
    const counts = db.prepare(`SELECT count(*) AS held,
      count(*) FILTER(WHERE state='stored') AS pending,
      count(*) FILTER(WHERE state='taken') AS taken,
      coalesce(sum(length(CAST(payload AS BLOB))) FILTER(WHERE state='stored'),0) AS packetBytes,
      coalesce(sum(length(CAST(payload AS BLOB))) FILTER(WHERE state='taken'),0) AS proofBytes
      FROM letters`).get();
    assert.ok(counts.held === meter.held && counts.packetBytes === meter.bytes);
    assert.ok(counts.pending + counts.taken === counts.held);
    return { ...counts, boxes: meter.boxes, controls: meter.controls };
  });
}

function locator({ packet, digest }) {
  return { mid: packet.mid, digest };
}

export async function measureMailbox({ path, advance, pause }) {
  const report = { cipherBytes, operations: {}, rejections: {} };
  let service = openMailbox({ path });
  const key = service.key;

  function reopen() {
    service.close();
    const start = performance.now();
    service = openMailbox({ path, existing: true });
    assert.ok(service.key === key);
    return elapsed(start);
  }

  function request(input) {
    const action = input.body?.action ?? input.action;
    const start = performance.now();
    const signed = service.handle(input, 'synthetic');
    const stats = report.operations[action] ??= { successful: 0, totalMs: 0 };
    stats.successful++;
    stats.totalMs += performance.now() - start;
    const body = verifyReceipt(signed, key);
    assert.ok(body.request === hashMail(input) && body.at === Date.now());
    return body.result;
  }

  function reject(input, code, name) {
    assert.throws(() => request(input), { code });
    report.rejections[name] = code;
  }

  function put(letter) {
    const { packet, digest } = letter;
    const result = request({ action: 'put', packet });
    assert.ok(result.box === packet.box && result.mid === packet.mid && result.digest === digest);
    assert.ok(result.until === packet.at + retention);
    return result;
  }

  function status(letter, expected) {
    const result = request({ action: 'status', box: letter.packet.box, ...locator(letter) });
    assert.ok(result.state === expected && result.box === letter.packet.box
      && result.mid === letter.packet.mid && result.digest === letter.digest);
    assert.equal(result.until, expected === 'missing' ? null : letter.packet.at + retention);
    if (expected !== 'taken') assert.ok(result.proof === null);
    return result;
  }

  async function fill(makeLetter, minutes) {
    const pending = new Map();
    for (let i = 0; i < minutes; i++) {
      for (let n = 0; n < 32; n++) {
        const letter = makeLetter();
        assert.equal(put(letter).state, 'stored');
        pending.set(letter.packet.mid, letter);
      }
      advance(60_000);
      await pause();
    }
    assert.equal(pending.size, 32 * minutes);
    return pending;
  }

  async function drain(receiver, pending) {
    let last;
    const batches = pending.size / 8;
    for (let i = 0; i < batches; i++) {
      const pull = receiver.control('pull');
      const { packets } = request(pull);
      assert.equal(packets.length, 8);
      for (const packet of packets) {
        const letter = pending.get(packet.mid);
        assert.ok(letter && hashMail(packet) === letter.digest);
        assert.ok(receiver.open(packet).signature === letter.signature);
        const ack = receiver.control('ack', locator(letter));
        const result = request(ack);
        assert.ok(result.state === 'taken' && result.box === packet.box
          && result.mid === packet.mid && result.digest === letter.digest
          && result.until === packet.at + retention && hashMail(result.proof) === hashMail(ack));
        pending.delete(packet.mid);
        last = { letter, ack, pull };
      }
      if (i % 8 === 7) await pause();
    }
    assert.ok(!pending.size && !request(receiver.control('pull')).packets.length);
    return last;
  }

  try {
    const hot = boxFor(key);
    const cold = boxFor(key);
    const reply = boxFor(key);
    for (const box of [hot, cold, reply]) {
      const { x, until } = box.route;
      const result = request(box.control('reserve', { x, until }));
      assert.ok(result.state === 'reserved' && result.box === box.route.box
        && result.x === x && result.until === until);
    }
    const makeHot = makeLetters(hot, reply);
    const makeCold = makeLetters(cold, reply);
    report.empty = snapshot(path);
    let first;
    let last;
    const started = performance.now();
    // Four 256-item queues. Move to a fresh minute before each limit check
    // so neither the 32/minute box limit nor source rates mask the result.
    for (let i = 0; i < 4; i++) {
      const pending = await fill(makeHot, 8);
      if (!i) {
        first = pending.values().next().value;
        report.pending = snapshot(path);
        assert.ok(report.pending.pending === 256 && report.pending.held === 256);
        reject({ action: 'put', packet: makeHot().packet }, 'CAPACITY', 'pendingFull');
        report.pendingReopenMs = reopen();
        status(first, 'stored');
      }
      last = await drain(hot, pending);
      if (!i) report.firstTaken = snapshot(path);
    }
    report.hotMs = elapsed(started);
    report.full = snapshot(path);
    assert.ok(report.full.taken === 1024 && !report.full.pending && report.full.proofBytes > 0);
    const extra = { action: 'put', packet: makeHot().packet };
    reject(extra, 'CAPACITY', 'heldFull');
    report.takenReopenMs = reopen();
    reject(extra, 'CAPACITY', 'heldFullAfterReopen');
    reject(last.pull, 'CONFLICT', 'replayedPull');
    const proof = status(last.letter, 'taken').proof;
    assert.ok(verifyControl(proof).key === key && hashMail(proof) === hashMail(last.ack));
    assert.ok(hashMail(request(last.ack).proof) === hashMail(proof));
    assert.ok(hashMail(put(last.letter).proof) === hashMail(proof));
    reject(hot.control('ack', { ...locator(last.letter), digest: first.digest }), 'CONFLICT', 'badDigest');
    assert.ok(!request(hot.control('pull')).packets.length);

    const waiting = await fill(makeCold, 3);
    const newest = Array.from(waiting.values()).at(-1);
    report.mixed = snapshot(path);
    assert.ok(report.mixed.pending === 96 && report.mixed.taken === 1024);
    const sweep = performance.now();
    advance(first.packet.at + retention - 1 - Date.now());
    assert.ok(verifyControl(status(first, 'taken').proof).digest === first.digest);
    advance(1);
    status(first, 'missing');
    advance(newest.packet.at + retention - 1 - Date.now());
    status(newest, 'stored');
    const fresh = request(cold.control('pull')).packets;
    assert.ok(fresh.length === 8 && fresh.every(packet => packet.at + retention > Date.now()
      && cold.open(packet).signature === waiting.get(packet.mid)?.signature));
    advance(1);
    // Physical cleanup lags the deadline. A pull must already be empty.
    assert.ok(!request(cold.control('pull')).packets.length);
    report.backlog = snapshot(path);
    assert.ok(report.backlog.held > 0);
    status(newest, 'missing');
    reject({ action: 'put', packet: newest.packet }, 'INVALID_RECORD', 'expiredPending');
    const maxPasses = Math.ceil(report.mixed.held / 64);
    for (let i = 0; i < maxPasses; i++) status(first, 'missing');
    report.cleanupMs = elapsed(sweep);
    report.cleanup = snapshot(path);
    assert.ok(!report.cleanup.held && !report.cleanup.proofBytes && !report.cleanup.packetBytes);
    report.cleanedReopenMs = reopen();
    reject({ action: 'put', packet: first.packet }, 'INVALID_RECORD', 'expiredTaken');
    for (const box of [hot, cold]) assert.ok(!request(box.control('pull')).packets.length);
    const refillStart = performance.now();
    const refill = await fill(makeHot, 8);
    report.refill = { ...snapshot(path), elapsedMs: elapsed(refillStart) };
    assert.ok(report.refill.pending === 256 && report.refill.held === 256);
    // Check the first new page against the new set, not just the queue length.
    const after = request(hot.control('pull')).packets;
    assert.ok(after.length === 8 && after.every(packet => hashMail(packet) === refill.get(packet.mid)?.digest));
    for (const stats of Object.values(report.operations)) stats.totalMs = +stats.totalMs.toFixed(3);
    return report;
  } finally {
    service.close();
  }
}
