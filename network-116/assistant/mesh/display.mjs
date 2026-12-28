// A local admission policy for a public search hit. No connections, signing
// material, delivery methods or cached positive responses are held here.
import { performance } from 'node:perf_hooks';
import { verifyDisplay, verifyProof } from '../../core/display.mjs';
import { digestString, isOwner, origin } from '../../core/wire.mjs';
import { list, plain } from '../finder/index.mjs';
import { ensure } from './discovery.mjs';

export function displayPolicy(options) {
  const pins = new Map();
  const sources = new Set();
  const rows = Object.hasOwn(options, 'displays') ? options.displays : [];
  ensure(list(rows, 32), 'INVALID_INPUT');
  for (const row of rows) {
    ensure(plain(row, ['node', 'pair', 'stamp', 'key']), 'INVALID_INPUT');
    const { node, pair, stamp, key } = row;
    ensure(origin(node) && !sources.has(node) && digestString(pair) && !pins.has(pair) && isOwner(key)
      && typeof stamp === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(stamp), 'INVALID_INPUT');
    // witnessPolicy has already validated the separate v7 allowlist.
    for (const witness of options.witnesses ?? []) {
      if (node !== witness.node && pair !== witness.pair) continue;
      ensure(node === witness.node && pair === witness.pair && stamp === witness.stamp, 'INVALID_INPUT');
    }
    sources.add(node);
    pins.set(pair, { pin: Object.freeze({ node, pair, stamp, key }) });
  }
  if (!pins.size) return null;

  // Tie every decision to the actual response object. Never reuse it on a
  // later result, including the same signed record on a retry or another site.
  const offers = new WeakMap();
  let wall = Date.now();
  let offset = wall - performance.now();

  function clock() {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now < wall) return null;
    const monotonic = performance.now();
    // A slowed local clock must not add lifetime to a forwarded declaration.
    offset = Math.max(offset, now - monotonic);
    wall = now;
    return { now, latest: monotonic + offset };
  }

  function remember(state, body) {
    if (state.tip === undefined || body.tip > state.tip) {
      state.tip = body.tip;
      state.root = body.root;
    } else if (body.tip === state.tip && state.root !== body.root) {
      // No number of replays of either root can repair this fork.
      state.root = null;
    }
  }

  function inspect(record, proof) {
    if (proof === false) return offers.set(record, false);
    const state = pins.get(record.body.pair);
    if (!proof || !state) return;
    const time = clock();
    if (!time) return;
    let body;
    try {
      body = verifyProof(state.pin, record, proof, time.now);
    } catch {
      // A bad path proves nothing about this candidate. A separately valid
      // seal can still invalidate an older root on this page or another job.
      try { remember(state, verifyDisplay(state.pin, proof.seal, time.now)); }
      catch { /* No trusted progress. The original live checks still apply. */ }
      return;
    }
    remember(state, body);
    const until = Math.min(body.until, record.body.expiresAt ?? Infinity);
    offers.set(record, { at: body.at, until, tip: body.tip });
  }

  async function search(call, query, deadline, report) {
    const started = clock();
    const reply = await call('meshSearch', { ...query, display: 1 }, deadline, report);
    if (!reply) return null;
    // The bounded call already rejected late I/O. Finish checking this
    // bounded page locally, including later vetoes and newer signed roots.
    // The original deadline still limits all subsequent network work.
    const { proofs, ...page } = reply;
    for (const [i, record] of page.records.entries()) {
      // Even when the clock is unreliable, false still vetoes this request.
      if (started || proofs[i] === false) inspect(record, proofs[i]);
    }
    return page;
  }

  function current(pair, evidence) {
    if (!evidence) return false;
    const state = pins.get(pair);
    const time = clock();
    return !!state?.root && state.tip === evidence.tip && time !== null
      && time.now >= evidence.at - 2000 && time.latest < evidence.until;
  }

  return { search, current, offer: record => offers.get(record), has: pair => pins.has(pair) };
}
