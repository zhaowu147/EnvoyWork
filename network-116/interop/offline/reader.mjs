// A fresh assistant receives only one entry, the host's witness policy and a
// digest for assertions. The original sites and publishing keys stay outside.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { load } from './sites.mjs';

export const words = { all: 'collection', five: 'available', blocked: 'unverified' };
const actions = ['find', 'lookup'];

export function fingerprint(core, records) {
  const heads = records.map(record => JSON.stringify(core.toHead(record))).sort();
  return createHash('sha256').update(JSON.stringify(heads)).digest('hex');
}

export async function reader(api, core, settings, policy = 'allow') {
  const { entry, pair, pin, expected } = settings;
  let approvals = 0;
  const options = {
    allowNode(node) {
      if (node === entry) return true;
      if (node !== pin.node) return false;
      approvals++;
      return policy !== 'deny';
    },
  };
  if (policy !== 'absent') options.witnesses = [{ pair, ...pin }];
  const network = await api.joinNetwork(entry, options);
  assert.equal(network.node, entry);

  async function query(action, term) {
    const input = action === 'find' ? { must: [[term]] } : { terms: [term] };
    const result = await network[action]({ ...input, limit: term === words.all ? 10 : 5 });
    assert.equal(result.node, entry);
    assert.equal(result.scope, 'mesh');
    assert.equal(result.coverage, 'local');
    assert.equal(result.evidence.length, result.records.length);
    assert.equal(result.cursor, null);
    return result;
  }

  async function blocked(term = words.five) {
    for (const action of actions) {
      const result = await query(action, term);
      assert.ok(['partial', 'unavailable'].includes(result.status));
      assert.deepEqual(result.records, []);
    }
    if (policy === 'deny') assert.ok(approvals > 0);
    if (policy === 'absent') assert.equal(approvals, 0);
  }

  async function verified(action, mixed = false) {
    const before = approvals;
    const result = await query(action, mixed ? words.all : words.five);
    assert.equal(result.status, mixed ? 'partial' : 'found');
    assert.equal(result.records.length, 5);
    assert.equal(fingerprint(core, result.records), expected);
    // Every retained result requires a new host permission for the W request.
    assert.ok(approvals - before >= 5);
    return result.records;
  }
  return { network, verified, blocked };
}

function summary(times) {
  times.sort((a, b) => a - b);
  const quantile = q => Number(times[Math.ceil(q * times.length) - 1].toFixed(2));
  return { complete: times.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95), maxMs: quantile(1) };
}

async function inspect({ assistant, settings }) {
  const api = await load(assistant, 'assistant/index.mjs');
  const core = await load(assistant, 'core/index.mjs');
  const session = await reader(api, core, settings);
  const stats = {};
  for (const action of actions) {
    const times = [];
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      const records = await session.verified(action);
      times.push(performance.now() - start);
      if (i === 0) {
        for (const record of records) {
          await assert.rejects(session.network.resolve(record), { code: 'UNAVAILABLE' });
        }
      }
    }
    stats[action] = summary(times);
    await session.verified(action, true);
  }
  await session.blocked(words.blocked);
  await assert.rejects(session.network.select(), { code: 'UNAVAILABLE' });
  return { ...stats, mixed: 2, suppressed: 2, noContact: 10, noGroup: 1 };
}

if (import.meta.main) {
  try {
    assert.ok(process.send);
    const [input] = await once(process, 'message');
    process.send(await inspect(input));
  } catch {
    process.exitCode = 1;
  } finally {
    process.disconnect?.();
  }
}

export async function cold(assistant, settings, signal) {
  const child = fork(join(import.meta.dirname, 'reader.mjs'), [], {
    env: {}, signal, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + import.meta.dirname],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    const closed = once(child, 'close');
    let response;
    child.once('message', value => { response = value; });
    child.send({ assistant, settings });
    assert.deepEqual(await closed, [0, null]);
    assert.equal(response.find.complete, 8);
    assert.equal(response.lookup.complete, 8);
    return response;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
