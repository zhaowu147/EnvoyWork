// One queue per gateway. Only validated, distinct keys from an admitted HTTP
// request can enter, so the 64 in-flight slots bound this round to 320 keys.
import { performance } from 'node:perf_hooks';
import { markRead } from './metrics.mjs';
import { fail } from './wire.mjs';

const windowMs = 50;

export function createMerge(directory, server) {
  const pending = new Set();
  let timer;
  let deadline;

  function detach(job) {
    pending.delete(job);
    job.res.off('close', job.cancel);
    if (!pending.size) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function flush() {
    const unique = new Map();
    const admitted = [];
    for (const job of pending) {
      if (job.res.destroyed) {
        job.cancel();
        continue;
      }
      detach(job);
      const names = job.keys.map(key => key.owner + '/' + key.id);
      const count = names.filter(name => !unique.has(name)).length;
      try {
        // Never insert a new key until this entire batch can pay for it.
        job.charge(count);
      } catch (error) {
        job.reject(error);
        continue;
      }
      markRead(job.res, count, names.length - count);
      const slots = names.map((name, i) => {
        if (!unique.has(name)) unique.set(name, { key: job.keys[i] });
        return unique.get(name);
      });
      admitted.push({ job, slots });
    }

    // Read each original once, including failed lookups. Neither partial
    // results nor errors are carried over into another round.
    for (const slot of unique.values()) {
      try {
        slot.value = directory.read({ ...slot.key });
      } catch (error) {
        slot.error = error;
      }
    }
    for (const { job, slots } of admitted) {
      const failed = slots.find(slot => Object.hasOwn(slot, 'error'));
      if (failed) job.reject(failed.error);
      else job.resolve(slots.map(slot => slot.value));
    }
  }

  function enqueue(keys, res, charge) {
    if (!server.listening || res.destroyed) fail('UNAVAILABLE');
    // A busy event loop can deliver input before a due timer fires. Do not
    // let a late arrival join that round, or extend the first caller's wait.
    const now = performance.now();
    if (pending.size && now >= deadline) flush();
    if (!pending.size) {
      deadline = now + windowMs;
      timer = setTimeout(flush, Math.max(1, Math.ceil(deadline - performance.now())));
    }
    return new Promise((resolve, reject) => {
      const job = { keys, res, charge, resolve, reject, cancel };
      function cancel() {
        detach(job);
        reject(new Error('UNAVAILABLE'));
      }
      pending.add(job);
      res.once('close', cancel);
    });
  }

  function cancel() {
    for (const job of pending) {
      if (!job.res.destroyed) job.res.setHeader('Connection', 'close');
      job.cancel();
    }
  }

  return { enqueue, cancel };
}
