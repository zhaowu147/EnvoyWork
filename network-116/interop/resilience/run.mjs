import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectPair, joinNetwork } from '../../assistant/index.mjs';
import { actor, checkEmpty, copies, draft, publish, question, receiveOne, reserve } from './actors.mjs';
import { cursor, exact, indexed, originals, restored, snapshot, until } from './checks.mjs';
import { cluster } from './cluster.mjs';

const report = {
  ok: false, stage: 0, failed: 0, timeouts: 0, interrupted: false,
  processes: 0, groups: 0, entrances: 0, independentFiles: 0, physicalHosts: 1, separateMachines: false,
  forcedStops: 0, blockedPair: 0, blockedMesh: 0, staleIndexHits: 0,
  newContactRefusals: 0, unexpectedPuts: 0, healthyPublished: 0, healthyVerified: 0,
  nodesRetained: 0, mailboxesRetained: 0, filesRetained: 0, cursorsRejected: 0,
  editsConfirmed: 0, withdrawalsConfirmed: 0, offlineReceived: 0, confirmedNotReplayed: 0,
  probes: 0, propagationMs: 0, recoveryMs: 0, cleanup: false,
};
const cancellation = new AbortController();
const { signal } = cancellation;
const stop = () => { report.interrupted = true; cancellation.abort(); };
const timer = setTimeout(() => { report.timeouts++; cancellation.abort(); }, 75_000);
const denied = error => ['INVALID_RECORD', 'UNAVAILABLE'].includes(error?.code);
const joinPair = (site, peer) => connectPair(site.url, { allowPeer: url => url === peer.url });

async function exercise(root, stack) {
  report.stage = 1;
  const sites = await cluster(root, stack, signal);
  const [a, b, c, d, x, y] = sites;
  const approved = new Set(sites.map(site => site.url));
  const enter = url => joinNetwork(url, { allowNode: node => approved.has(node) });
  const puts = () => sites.reduce((n, site) => n + site.counts.puts, 0);
  const waitFor = test => until(signal, report, test);
  const identity = await Promise.all(sites.map((site, i) => snapshot(site, i < 4)));
  assert.equal(new Set(identity.map(item => item.key)).size, 6);
  assert.equal(new Set(identity.slice(0, 4).map(item => item.mailKey)).size, 4);
  report.processes = sites.length;
  report.groups = 2;
  report.entrances = 2;
  report.independentFiles = new Set(identity.flatMap(item => item.files)).size;
  assert.equal(report.independentFiles, 16);

  report.stage = 2;
  const group = await joinPair(a, b);
  const author = actor(root, stack, 'author', group, true);
  const expires = Date.now() + 600_000;
  const contact = await reserve(author, expires);
  const term = randomUUID();
  const keys = [];
  for (let i = 0; i < 3; i++) keys.push(await publish(author, term, contact));
  const query = { must: [[term]], owner: keys[0].owner };
  author.close();
  let initial;
  const entry = identity[4].channel;
  report.propagationMs = await waitFor(async () => {
    initial = await originals(group, keys, 1);
    return initial && await indexed(entry, term, initial);
  });
  const [anchor, editing, removing] = initial;
  const first = await enter(x.url + '/agent/v1/SKILL.md');
  const seen = await first.find(query);
  assert.ok(seen.status === 'found' && exact(seen.records, initial));
  const oldIndexCursor = await cursor(x, entry, query, true);
  const oldDirectoryCursor = await cursor(b, identity[1].channel, query, false);

  report.stage = 3;
  const asker = actor(root, stack, 'asker', await first.resolve(anchor), true);
  await reserve(asker, expires);
  const asked = await asker.chat.ask(question(anchor, expires));
  copies(asked, 'stored');
  const writer = actor(root, stack, 'author', group, false);
  await receiveOne(writer, asked, 'ask');
  report.offlineReceived++;
  copies(await asker.chat.status(asked.mid), 'taken');
  asker.close();
  const reply = await writer.chat.accept({ thread: asked.thread, text: randomUUID(), until: expires - 20_000 });
  copies(reply, 'stored');
  assert.equal(puts(), 4);

  report.stage = 4;
  a.isolate(true);
  b.isolate(true);
  await waitFor(() => a.counts.blockedPair + b.counts.blockedPair > 0
    && a.counts.blockedMesh + b.counts.blockedMesh > 0);
  const changed = await writer.publisher.edit(keys[1].id, draft(term, contact));
  assert.ok(changed.status === 'published' && changed.version === 2);
  const withdrawn = await writer.publisher.withdraw(keys[2].id);
  assert.ok(withdrawn.status === 'withdrawn' && withdrawn.version === 2);
  const newer = await group.local.read(keys[1]);
  const removed = await group.local.read(keys[2]);
  assert.ok(newer.status === 'active' && newer.record.body.version === 2);
  assert.ok(removed.status === 'withdrawn' && removed.record.body.version === 2);
  writer.close();
  for (const i of [1, 2]) {
    const old = await group.remote.read(keys[i]);
    assert.ok(old.status === 'active' && old.record.signature === initial[i].signature);
  }
  assert.ok(await indexed(entry, term, initial));
  report.staleIndexHits += 2;

  report.stage = 5;
  const isolated = await enter(x.url + '/mcp');
  const partial = await isolated.find(query);
  assert.ok(partial.status === 'partial' && exact(partial.records, [anchor]));
  const probe = actor(root, stack, 'probe', await joinPair(a, b), true);
  await reserve(probe, expires);
  async function rejectContact(network, record) {
    const before = puts();
    await assert.rejects(network.resolve(record), denied);
    // Try the real send policy as well, with both channel references already
    // known. A missing route or denied test consent must not explain refusal.
    await assert.rejects(probe.chat.ask(question(record, expires)), denied);
    report.unexpectedPuts += puts() - before;
    assert.equal(report.unexpectedPuts, 0);
    report.newContactRefusals++;
  }
  await rejectContact(isolated, editing);
  await rejectContact(isolated, removing);

  report.stage = 6;
  await b.stop(true);
  report.forcedStops++;
  assert.ok(!b.alive() && [a, c, d, x, y].every(site => site.alive()));
  assert.ok(await indexed(entry, term, initial));
  report.staleIndexHits += initial.length;
  const newcomer = await enter(x.url);
  const incomplete = await newcomer.find(query);
  assert.ok(['partial', 'unavailable'].includes(incomplete.status) && incomplete.records.length === 0);
  await rejectContact(newcomer, anchor);
  probe.close();

  report.stage = 7;
  const other = await joinPair(c, d);
  const healthy = actor(root, stack, 'healthy', other, true);
  const different = randomUUID();
  const key = await publish(healthy, different, false);
  healthy.close();
  report.healthyPublished++;
  let visible;
  await waitFor(async () => {
    visible = await originals(other, [key], 1);
    return visible && await indexed(identity[5].channel, different, visible);
  });
  const independent = await enter(y.url + '/mcp');
  const fresh = await independent.find({ must: [[different]] });
  assert.ok(fresh.status === 'found' && exact(fresh.records, visible) && !b.alive());
  report.healthyVerified++;

  report.stage = 8;
  // Keep the partition in place until the new processes have proved their
  // identities and their own durable contents without help from a mirror.
  await b.start();
  const back = await restored(b, identity[1], report);
  assert.ok((await back.read(keys[1])).record.signature === editing.signature);
  await oldDirectoryCursor();
  report.cursorsRejected++;
  await a.stop();
  await a.start();
  const original = await restored(a, identity[0], report);
  assert.ok((await original.read(keys[1])).record.signature === newer.record.signature);
  assert.ok((await original.read(keys[2])).record.signature === removed.record.signature);
  await x.stop();
  await x.start();
  const reopened = await restored(x, identity[4], report);
  assert.ok(await indexed(reopened, term, initial));
  await oldIndexCursor();
  report.cursorsRejected++;

  report.stage = 9;
  const recovered = await joinPair(a, b);
  const expected = [anchor, newer.record];
  report.blockedPair = a.counts.blockedPair + b.counts.blockedPair;
  report.blockedMesh = a.counts.blockedMesh + b.counts.blockedMesh;
  a.isolate(false);
  b.isolate(false);
  report.recoveryMs = await waitFor(async () => {
    const active = await originals(recovered, [keys[1]], 2);
    const tombstone = await originals(recovered, [keys[2]], 2, 'withdrawn');
    return active && tombstone && exact(active, [newer.record]) && exact(tombstone, [removed.record])
      && await indexed(reopened, term, expected);
  });
  const reader = await enter(x.url);
  const after = await reader.find(query);
  assert.ok(after.status === 'found' && exact(after.records, expected));
  await assert.rejects(reader.resolve(editing), denied);
  await assert.rejects(reader.resolve(removing), denied);
  report.editsConfirmed++;
  report.withdrawalsConfirmed++;

  report.stage = 10;
  const recipient = actor(root, stack, 'author', recovered, false);
  const sender = actor(root, stack, 'asker', recovered, false);
  await checkEmpty(recipient);
  copies(await sender.chat.retry(asked.mid), 'taken');
  assert.equal(puts(), 4);
  report.confirmedNotReplayed++;
  copies(await recipient.chat.status(reply.mid), 'stored');
  await receiveOne(sender, reply, 'accept');
  report.offlineReceived++;
  copies(await recipient.chat.retry(reply.mid), 'taken');
  assert.equal(puts(), 4);
  sender.close();
  const returned = actor(root, stack, 'asker', recovered, false);
  await checkEmpty(returned);
  report.confirmedNotReplayed++;
  assert.ok(sites.every(site => site.alive()));
  report.stage = 11;
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const started = performance.now();
let root;
try {
  assert.equal(process.argv.length, 2);
  assert.equal(process.versions.node.split('.')[0], '24');
  process.umask(0o077);
  {
    using space = mkdtempDisposableSync(join(tmpdir(), 'ew116-resilience-'));
    root = realpathSync(space.path);
    await using stack = new AsyncDisposableStack();
    await exercise(root, stack);
  }
  signal.throwIfAborted();
  assert.ok(!existsSync(root));
  report.ok = true;
} catch (error) {
  report.failed++;
  // Only a numeric source line, never a stack, system diagnostic or payload.
  const source = error.suppressed ?? error;
  const line = source.stack?.match(/resilience\/(?:run|actors|cluster|checks)\.mjs:(\d+)/);
  report.failureLine = Number(line?.[1] ?? 0);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  report.cleanup = !root || !existsSync(root);
  report.elapsedMs = Math.ceil(performance.now() - started);
  console.log(JSON.stringify(report));
}
