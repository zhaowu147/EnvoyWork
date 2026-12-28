import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { hashMail, mailId, verifyControl, verifyReceipt } from '../../core/mail.mjs';
import { openMailbox } from '../../mailbox/index.mjs';
import { boxFor, cipherBytes, day, retention } from './letters.mjs';
import { elapsed, pages } from './measure.mjs';

function budget(limit, counts = true) {
  return {
    limit, reference70: Math.ceil(limit * .70), reference85: Math.ceil(limit * .85),
    ...(counts ? { dailyForThirtyDays: Math.floor(limit / 30) } : {}),
  };
}

function projection() {
  const dailyUsers = 20_000;
  const dailyPerUser = 5;
  const days = 30;
  const held = dailyUsers * dailyPerUser * days;
  const station = budget(4_000_000);
  return {
    original: budget(1024), expanded: budget(4096), station,
    dailyUsers, dailyPerUser, days, held, retainedPercent: 100 * held / station.limit,
    pendingBytes: budget(24 * 2 ** 30, false), fileBytes: budget(32 * 2 ** 30, false),
    reserveBytes: 128 * 2 ** 20, pendingPerBox: 256, pendingBytesPerBox: 2 * 2 ** 20,
    perMinutePerBox: 32, perMinutePerSource: 240,
  };
}

async function run() {
  const started = performance.now();
  const wallClock = Date.now;
  let now = 1_800_000_000_000;
  let stage = 'setup';
  let space, path, service, result;
  const rejected = {};
  const operations = { reserve: 0, put: 0, pull: 0, ack: 0, status: 0 };
  let reopens = 0;
  let interrupted = false;
  const stop = () => { interrupted = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  async function pause() {
    await setImmediate();
    if (interrupted) throw new Error();
  }

  function call(input) {
    const receipt = verifyReceipt(service.handle(input, 'sample'), service.key);
    assert.ok(receipt.request === hashMail(input) && receipt.at === now);
    operations[input.body?.action ?? input.action]++;
    return receipt.result;
  }

  function reopen(heldLimit) {
    const key = service.key;
    service.close();
    service = undefined;
    service = openMailbox({ path, existing: true, ...(heldLimit ? { heldLimit } : {}) });
    assert.ok(service.key === key);
    assert.equal(service.usage().heldLimit, heldLimit ?? 1024);
    reopens++;
  }

  function snapshot(held, pending) {
    const usage = service.usage();
    const { fileBytes, reusableBytes, freePages } = pages(path);
    assert.equal(usage.fileBytes, fileBytes);
    assert.equal(usage.reusableBytes, reusableBytes);
    assert.equal(usage.held, held);
    assert.equal(usage.pending, pending);
    assert.equal(usage.bytes > 0, pending > 0);
    return { ...usage, freePages };
  }

  function reserve(person) {
    const { x } = person.route;
    assert.equal(call(person.control('reserve', { x, until: now + 60 * day })).state, 'reserved');
  }

  // As in mailbox/measure.mjs, the opaque bytes model storage, not decryption.
  function sample(person) {
    return {
      box: person.route.box, mid: mailId(), at: now,
      enc: randomBytes(32).toString('base64url'), ct: randomBytes(cipherBytes).toString('base64url'),
    };
  }

  function refuseNew(person, reason) {
    const packet = sample(person);
    assert.throws(() => call({ action: 'put', packet }), { code: 'CAPACITY' });
    assert.equal(status(packet).state, 'missing');
    rejected[reason] = 'CAPACITY';
  }

  function status(packet) {
    const digest = hashMail(packet);
    const result = call({ action: 'status', box: packet.box, mid: packet.mid, digest });
    assert.ok(result.box === packet.box && result.mid === packet.mid && result.digest === digest);
    if (result.state === 'missing') assert.ok(result.until === null && result.proof === null);
    else assert.equal(result.until, packet.at + retention);
    return result;
  }

  const pending = new Map();
  function drain(person) {
    while (pending.size) {
      const { packets } = call(person.control('pull'));
      assert.equal(packets.length, Math.min(8, pending.size));
      for (const packet of packets) {
        const { mid } = packet;
        const digest = hashMail(packet);
        assert.ok(pending.get(mid) === digest);
        const ack = person.control('ack', { mid, digest });
        const taken = call(ack);
        assert.equal(taken.state, 'taken');
        assert.ok(hashMail(taken.proof) === hashMail(ack));
        pending.delete(mid);
      }
    }
    assert.equal(call(person.control('pull')).packets.length, 0);
  }

  async function fill(person, count, collect = true) {
    let first;
    for (let remaining = count; remaining > 0; remaining -= 32) {
      await pause();
      for (let i = 0; i < Math.min(remaining, 32); i++) {
        const packet = sample(person);
        first ??= packet;
        const stored = call({ action: 'put', packet });
        assert.equal(stored.state, 'stored');
        assert.ok(stored.digest === hashMail(packet) && stored.until === now + retention);
        pending.set(packet.mid, stored.digest);
      }
      if (collect) drain(person);
      now += 60_000;
    }
    return first;
  }

  async function expire(person, packet) {
    now += retention;
    const start = performance.now();
    const before = service.usage().held;
    assert.equal(call(person.control('pull')).packets.length, 0);
    const afterFirst = service.usage().held;
    assert.equal(before - afterFirst, 64);
    let calls = 1;
    while (service.usage().held && calls < Math.ceil(before / 64)) {
      assert.equal(status(packet).state, 'missing');
      calls++;
      await pause();
    }
    assert.equal(status(packet).state, 'missing');
    assert.throws(() => call({ action: 'put', packet }), { code: 'INVALID_RECORD' });
    return { before, afterFirst, calls, elapsedMs: elapsed(start), ...snapshot(0, 0) };
  }

  try {
    assert.equal(process.argv.length, 2);
    assert.equal(process.versions.node.split('.')[0], '24');
    space = mkdtempDisposableSync(join(tmpdir(), 'ew-cycles-'));
    path = join(space.path, 'sample.sqlite');
    Date.now = () => now;
    service = openMailbox({ path });
    const hot = boxFor(service.key);
    const other = boxFor(service.key);
    reserve(hot);
    reserve(other);
    stage = 'original';
    const first = await fill(hot, 1024);
    refuseNew(hot, 'defaultFull');
    const original = snapshot(1024, 0);
    const proof = status(first).proof;
    const control = verifyControl(proof);
    assert.ok(control.action === 'ack' && control.key === service.key && control.mid === first.mid
      && control.box === first.box && control.digest === hashMail(first));

    stage = 'pending';
    reopen(4096);
    assert.ok(hashMail(status(first).proof) === hashMail(proof));
    await fill(hot, 256, false);
    refuseNew(hot, 'pendingFull');
    const backlog = snapshot(1280, 256);
    reopen();
    refuseNew(hot, 'downgradedWithPending');
    drain(hot);
    refuseNew(hot, 'downgradedAfterPickup');
    assert.ok(hashMail(call({ action: 'put', packet: first }).proof) === hashMail(proof));
    drain(hot);

    stage = 'expanded';
    reopen(4096);
    await fill(hot, 4096 - 1280);
    refuseNew(hot, 'expandedFull');
    reopen(4096);
    refuseNew(hot, 'expandedFullAfterRestart');
    assert.ok(hashMail(status(first).proof) === hashMail(proof));
    await fill(other, 1);
    const expanded = snapshot(4097, 0);
    stage = 'firstExpiry';
    const firstExpiry = await expire(hot, first);
    assert.ok(firstExpiry.reusableBytes > expanded.reusableBytes);

    stage = 'refill';
    reopen(4096);
    reserve(hot);
    const refillStart = now;
    let second;
    for (let i = 0; i < 30; i++) {
      now = refillStart + i * day;
      const batch = await fill(hot, 35);
      second ??= batch;
    }
    const refill = snapshot(1050, 0);
    assert.ok(refill.reusableBytes < firstExpiry.reusableBytes);
    reopen();
    refuseNew(hot, 'secondCycleDefault');
    assert.equal(status(second).state, 'taken');
    stage = 'secondExpiry';
    const secondExpiry = await expire(hot, second);
    reopen();
    await fill(hot, 1);
    const recovered = snapshot(1, 0);
    await pause();
    result = {
      ok: true,
      measured: {
        original, backlog, expanded, firstExpiry, refill, secondExpiry, recovered,
        rejected, operations, reopens, cipherBytes,
      },
      projected: projection(),
    };
  } catch {
    result = { ok: false, stage: interrupted ? 'interrupted' : stage };
  } finally {
    Date.now = wallClock;
    try {
      service?.close();
    } catch {
      result = { ok: false, stage: 'close' };
    }
    try {
      space?.remove();
      result.temporaryRemoved = Boolean(space);
    } catch {
      result = { ok: false, stage: 'cleanup', temporaryRemoved: false };
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (!result.ok) process.exitCode = 1;
  console.log(JSON.stringify({ ...result, durationMs: elapsed(started) }));
}

if (import.meta.main) await run();
