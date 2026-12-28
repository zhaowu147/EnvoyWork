// Public display only. This module neither opens an original pair nor returns
// a channel. The only operation it can request from a witness is a fresh check.
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { toHead } from '../../core/index.mjs';
import { digestString, origin } from '../../core/wire.mjs';
import { readWitness } from '../../transport/witness.mjs';
import { boundedCalls, createHistory, list, maxActionMs, plain } from '../finder/index.mjs';
import { ensure } from './discovery.mjs';

const missed = () => ({ failed: true, item: null });

export function witnessPolicy(options, allowed) {
  const rows = Object.hasOwn(options, 'witnesses') ? options.witnesses : [];
  ensure(list(rows, 32), 'INVALID_INPUT');
  const checks = new Map();
  for (const row of rows) {
    ensure(plain(row, ['pair', 'node', 'stamp']), 'INVALID_INPUT');
    const { pair, node, stamp } = row;
    ensure(digestString(pair) && !checks.has(pair) && origin(node)
      && typeof stamp === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(stamp), 'INVALID_INPUT');
    const pin = Object.freeze({ node, stamp });
    const call = boundedCalls({
      node,
      async check({ key, deadline }) {
        if (!await allowed(node, deadline) || performance.now() >= deadline) return null;
        return readWitness(pin, key, deadline);
      },
    }, node);
    checks.set(pair, (key, pageDeadline, report) => {
      // Start the item clock before asking the host. The transport must
      // stop any remaining attempt when this item or page runs out of time.
      const deadline = Math.min(pageDeadline, performance.now() + maxActionMs);
      return call('check', { key, deadline }, deadline, report);
    });
  }
  return checks;
}

function keyOf({ record: { body: { owner, id } } }) {
  return { owner, id };
}

// Successful replies from a surviving original are constraints, even when
// the other end fails the whole batch. Keep no response beyond this job.
function observations(report) {
  const replies = new Map();
  const track = code => report?.(code);
  track.onRead = (node, reply, failure) => replies.set(node, { reply, failure });
  return { replies, track };
}

export function displayReader({ pair, check, sites, group, heads, offline }) {
  const history = group?.reader.history ?? createHistory(pair, heads);
  const originals = [...sites.values()].filter(site => site.channel.pair === pair);
  const single = originals.length === 1 ? originals[0] : null;
  const surviving = single && boundedCalls(single.channel, single.channel.node, single.current);

  async function witnessed(candidate, deadline, report) {
    if (!history.current(candidate)) return missed();
    const key = keyOf(candidate);
    const head = await check({ pair, ...key }, deadline, report);
    if (!head) return missed();
    // A different but valid signed state must still stop a later rollback.
    const verified = history.observeHead(head, key, report);
    if (!verified || !history.current(candidate)
        || !isDeepStrictEqual(verified, toHead(candidate.record))) return missed();
    return { failed: false, item: { ...candidate, witnessed: true } };
  }

  async function readMany(items, deadline, report, batch) {
    const { replies, track } = observations(report);
    let results = items.map(missed);
    if (group) {
      if (!group.current()) return results;
      results = batch
        ? await group.reader.readBatch(items, deadline, track)
        : [await group.reader.read(items[0], deadline, track)];
    } else if (surviving) {
      const key = keyOf(items[0]);
      const reply = await surviving('read', key, deadline, track);
      if (reply?.record) history.inspectRead(reply.record, key, report);
    } else if (originals.length) {
      // A discovered but nonreciprocal pair is not an offline group.
      return results;
    }

    const absent = [];
    let refused = false;
    const compatible = items.map(() => true);
    for (const site of originals) {
      const node = site.channel.node;
      const observed = replies.get(node);
      if (!observed?.reply) {
        if (observed?.failure === 'UNAVAILABLE') absent.push(node);
        else refused = true;
        continue;
      }
      const rows = batch ? observed.reply.items : [observed.reply];
      for (const [i, row] of rows.entries()) {
        const item = items[i];
        if (row.status === 'conflict' || row.status === 'expired') item.head.blocked = row.status;
        if (row.status !== 'active' || row.record.signature !== item.record.signature) compatible[i] = false;
      }
    }
    if (refused || (group && !absent.length)) return results;
    const eligible = i => results[i].failed && compatible[i] && history.current(items[i]);
    if (!items.some((_, i) => eligible(i))) return results;
    const unreachable = await Promise.all(absent.map(node => offline(node, deadline)));
    if (!unreachable.every(Boolean)) return results;
    // Preserve the existing page budget and worker count. Never turn a
    // failed original batch into another original read or a search replay.
    for (let i = 0; i < items.length && performance.now() < deadline; i++) {
      if (eligible(i)) results[i] = await witnessed(items[i], deadline, report);
    }
    return results;
  }

  return {
    history,
    read: async (item, deadline, report) => (await readMany([item], deadline, report, false))[0],
    readBatch: group?.reader.readBatch
      ? (items, deadline, report) => readMany(items, deadline, report, true) : null,
  };
}
