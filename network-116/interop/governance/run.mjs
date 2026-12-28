import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { stage } from './releases.mjs';
import { openSite } from './sites.mjs';
import { matrix, ready, sample } from './queries.mjs';
import { contract, refuse } from './protocol.mjs';
import { mixedTiming, mixedWrites, partition, switchEntry } from './recovery.mjs';

const report = { entries: 0, singleQueries: 0, batchQueries: 0, failed: 0 };
let step = 'options';
const cancellation = new AbortController();
const stop = () => cancellation.abort();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

async function run() {
  process.umask(0o077);
  assert.equal(process.versions.node.split('.')[0], '24');
  const { values } = parseArgs({ options: {
    baseline: { type: 'boolean' }, 'original-source': { type: 'string' },
  } });
  using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-governance-'));
  const root = realpathSync(space.path);
  await using stack = new AsyncDisposableStack();
  step = 'original';
  const original = await stage(root, true, values['original-source']);
  const kits = [original];
  if (!values.baseline) {
    step = 'candidate';
    kits.push(await stage(root, false));
  }
  step = 'baseline';
  const open = name => openSite(stack, root, name, cancellation.signal);
  const a = await open('first');
  const b = await open('second');
  const index = values.baseline ? null : await open('index');
  const sites = [a, b];
  await a.start(original, { peer: b });
  await b.start(original, { peer: a });
  const data = sample(original.core, a, b, index);
  const writer = await original.api.connectPairNode(a.url);
  for (const record of data.posts) assert.equal((await writer.submit(record)).status, 'stored');
  const initial = await Promise.all(sites.map(site => ready(original, site, data)));
  assert.notEqual(initial[0].card.body.key, initial[1].card.body.key);
  const labels = await Promise.all(sites.map(site => contract(site, data.keys)));
  await matrix(report, kits, sites, data);
  if (!values.baseline) {
    const candidate = kits[1];
    for (const [i, site] of sites.entries()) {
      step = i === 0 ? 'mixed' : 'upgraded';
      await site.stop();
      await site.start(candidate, { peer: sites[1 - i], batch: true });
      const reopened = await ready(candidate, site, data);
      assert.ok(reopened.card.body.key === initial[i].card.body.key);
      assert.notEqual(reopened.meshEpoch, initial[i].meshEpoch);
      await contract(site, data.keys, labels[i]);
      await matrix(report, kits, sites, data);
      if (i === 0) {
        await matrix(report, kits, [b, a], data);
        await mixedWrites(report, kits, sites);
      }
    }
    step = 'rejection';
    await refuse(report, candidate, sites, data);
    step = 'timing';
    await mixedTiming(report, kits, sites, data);
    step = 'switch';
    await switchEntry(report, kits, sites, index, data);
    step = 'partition';
    const current = await partition(report, kits, sites, data, initial[0].card.body.key);
    step = 'disabled';
    for (const site of sites) await site.stop();
    for (const [i, site] of sites.entries()) {
      await site.start(candidate, { peer: sites[1 - i] });
      const off = await ready(candidate, site, data, current);
      assert.ok(off.card.body.key === initial[i].card.body.key);
      await contract(site, data.keys, labels[i]);
    }
    await matrix(report, kits, sites, { ...data, posts: current,
      keys: [data.keys[0], ...data.keys.slice(2)] });
  }
  step = 'cleanup';
}

try {
  await run();
  cancellation.signal.throwIfAborted();
  console.log(JSON.stringify({ status: 'passed', ...report }));
} catch (error) {
  report.failed++;
  const at = error.stack?.match(/governance\/(\w+)\.mjs:(\d+)/);
  console.log(JSON.stringify({ status: 'failed', step, ...report, line: Number(at?.[2] ?? 0), unit: at?.[1] }));
  process.exitCode = 1;
} finally {
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
}
