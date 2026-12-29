// Sequential synthetic fixtures. All reported call times include process startup and exit.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { generateIdentity, newId, tariff } from '../../protocol/client.mjs';
import { openEscrow } from '../index.mjs';

function stats(times) {
  times.sort((a, b) => a - b);
  const pick = fraction => Number(times[Math.ceil(times.length * fraction) - 1].toFixed(2));
  return { count: times.length, p50Ms: pick(0.5), p95Ms: pick(0.95), maxMs: pick(1) };
}

function time(times, operation) {
  const start = performance.now();
  const result = operation();
  times.push(performance.now() - start);
  return result;
}

function checkReceipts(api, receipts, lookup) {
  for (const receipt of receipts) {
    const result = time(lookup, () => api.lookup(receipt.reference));
    if (!isDeepStrictEqual(result, receipt)) throw new Error('UNAVAILABLE');
  }
}

// Both orders in a batch are ready before the first call of each phase.
function caseBatch(api, holds, times, single) {
  const cases = holds.map(hold => ({ ...hold, case: 11, delivery: 9, ...(single ? {} : { proposal: 13 }) }));
  const receipts = [];
  const deposits = payer => cases.map(item => ({
    ...item, op: 'deposit', reference: newId(), payer: item[payer], fee: tariff.legacyAdvance,
  }));
  const outcomes = cases.map(item => ({
    ...item, op: 'execute', reference: newId(), decision: 20, sellerBps: 6000,
    ...(single ? {} : { buyerDeposit: tariff.legacyAdvance, sellerDeposit: tariff.legacyAdvance }),
  }));
  const phases = single ? [holds, outcomes] : [holds, deposits('buyer'), deposits('seller'), outcomes];
  for (const phase of phases) {
    const ready = performance.now();
    for (const item of phase) {
      times.queue.push(performance.now() - ready);
      receipts.push(time(times[item.op], () => api.settle(item)));
    }
  }
  return receipts;
}

async function measure(count, profile) {
  const single = profile === 'decision';
  const provider = newId();
  const buyer = (await generateIdentity()).address;
  const seller = (await generateIdentity()).address;
  const arbitrator = profile ? (await generateIdentity()).address : undefined;
  const dir = mkdtempSync(join(tmpdir(), 'trade-ledger-measure-'));
  const size = () => statSync(join(dir, 'ledger.sqlite')).size;
  const times = profile ? { fund: [], execute: [], lookup: [], queue: [] } : { fund: [], release: [], lookup: [] };
  if (profile === 'dispute') times.deposit = [];
  const config = { dir, provider, arbitrator, ...(single ? { rules: 'trade-3.5' } : {}) };
  const maxReceiptBytes = { fund: 0, execute: 0 };
  const batch = [];
  let api;
  try {
    api = openEscrow({ ...config, mode: 'create' });
    const initialBytes = size();
    for (let i = 0; i < count; i++) {
      const hold = {
        provider, ledger: api.id, space: newId(), agreement: newId() + newId(), reference: newId(),
        op: 'fund', buyer, seller, amount: 12375 + i, currency: 'EUR',
        plan: i % 2 ? 'standard' : 'flat', escrowBps: 3333, platformBps: 7525,
        payment: 'card', payout: 'fast', delivery: null,
      };
      if (profile) {
        batch.push(hold);
        if (batch.length < 2 && i < count - 1) continue;
        const receipts = caseBatch(api, batch.splice(0), times, single);
        if (single) {
          for (const receipt of receipts) {
            const bytes = Buffer.byteLength(JSON.stringify(receipt));
            maxReceiptBytes[receipt.op] = Math.max(maxReceiptBytes[receipt.op], bytes);
          }
          api.close();
          times.reopen ??= [];
          api = time(times.reopen, () => openEscrow({ ...config, mode: 'existing' }));
        }
        checkReceipts(api, receipts, times.lookup);
      } else {
        const payout = { ...hold, op: 'release', reference: newId(), delivery: i + 9 };
        const funded = time(times.fund, () => api.settle(hold));
        const released = time(times.release, () => api.settle(payout));
        checkReceipts(api, [funded, released], times.lookup);
      }
    }
    return {
      spaces: count, initialBytes, databaseBytes: size(),
      ...(single ? { maxReceiptBytes } : {}),
      ...Object.fromEntries(Object.entries(times).map(([name, samples]) => [name, stats(samples)])),
    };
  } finally {
    api?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const count = process.argv[2] ?? '32';
const profile = process.argv[3];
if (process.argv.length > 4 || ![undefined, 'decision', 'dispute'].includes(profile)
    || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(count)) {
  console.error('Usage: node escrow/test/measure.mjs [1..100] [decision|dispute]');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(await measure(Number(count), profile)));
  } catch {
    console.error('Measurement failed.');
    process.exitCode = 1;
  }
}
