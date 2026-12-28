// Independent exit drill for EnvoyWork 116. No database inspection, seeded
// answers, shared user state or alternate network implementation.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createFleet } from './fleet.mjs';
import { createVisits } from './visits.mjs';

const base = fileURLToPath(new URL('../', import.meta.url));
const paths = ['', '/agent/v1/SKILL.md', '/mcp'];
const layers = [
  { count: 34, first: 0, leave: [] },
  { count: 33, first: 2, leave: [0, 1] },
  { count: 33, first: 5, leave: [2, 3, 4] },
];
const summary = { planned: 100, verified: 0, failures: 0, rounds: [], noEntry: false, cleaned: false };
let step = 'options';

function check(ok) {
  if (!ok) throw new Error('MISMATCH');
}

function roots() {
  const { values } = parseArgs({ options: {
    'server-root': { type: 'string' }, 'assistant-root': { type: 'string' },
  } });
  check(process.versions.node.split('.')[0] === '24');
  const serverRoot = realpathSync(resolve(values['server-root'] ?? base));
  const assistantRoot = realpathSync(resolve(values['assistant-root'] ?? base));
  check(statSync(join(serverRoot, 'server.mjs')).isFile());
  check(statSync(join(assistantRoot, 'assistant/index.mjs')).isFile());
  return { serverRoot, assistantRoot };
}

function user(root, number) {
  const folder = join(root, 'user-' + number);
  mkdirSync(folder, { mode: 0o700 });
  return folder;
}

async function verifyLayer(fleet, first, api) {
  const live = fleet.origins.slice(first);
  check(fleet.origins.every((_, i) => fleet.alive(i) === (i >= first)));
  const keys = new Set();
  for (const origin of live) {
    const channel = await api.connectMeshNode(origin);
    check(channel.node === origin && channel.card.body.node === origin);
    keys.add(channel.card.body.key);
  }
  check(keys.size === live.length);
}

async function round(context, number) {
  const { fleet, api, root, visits, identities } = context;
  const { leave, first, count } = layers[number];
  step = 'shutdown';
  await fleet.stop(leave);
  step = 'readiness';
  await verifyLayer(fleet, first, api);
  const metrics = {
    sites: 15 - first, users: count, readers: 0, published: false, firstQuestion: false,
    answered: false, revised: false, removed: false,
  };
  summary.rounds.push(metrics);
  const start = summary.verified;
  const writer = user(root, start);
  const asker = user(root, start + 1);
  const home = fleet.origins[first] + paths[number];
  const away = fleet.origins[14] + paths[(number + 1) % paths.length];
  const write = action => visits.run(action, home, writer);
  const ask = action => visits.run(action, away, asker);
  const fresh = (action, folder) => visits.run(action, away, folder);

  step = 'publish';
  const initial = await write('publish');
  check(initial.post && initial.identity && !identities.has(initial.identity));
  identities.add(initial.identity);
  metrics.published = true;

  // The child process has exited before the next one even starts.
  step = 'offlineQuestion';
  const question = await ask('ask');
  check(question.post === initial.post && question.question && !identities.has(question.identity));
  identities.add(question.identity);
  metrics.firstQuestion = true;
  step = 'reopenWriter';
  const answer = await write('answer');
  check(answer.identity === initial.identity && answer.question === question.question && answer.answer);
  step = 'receiveAnswer';
  const received = await ask('confirm');
  check(received.identity === question.identity && received.post === initial.post
    && received.question === question.question && received.answer === answer.answer);
  metrics.answered = true;
  summary.verified += 2;

  // Each reader is a fresh process with a single seed. Reserve one new
  // ordinary reader for the revised post. Never send a digest to a child.
  step = 'ordinaryReaders';
  for (let i = 2; i < count - 1; i += 3) {
    const batch = [];
    for (let j = i; j < Math.min(i + 3, count - 1); j++) {
      const entry = fleet.origins[14 - j % 4] + paths[j % paths.length];
      batch.push(visits.run(j % 2 ? 'lookup' : 'find', entry, user(root, start + j)));
    }
    const outcomes = await Promise.allSettled(batch);
    let failure;
    for (const result of outcomes) {
      if (result.status === 'fulfilled' && result.value.post === initial.post) {
        metrics.readers++;
        summary.verified++;
      } else {
        failure ??= result.reason ?? new Error('MISMATCH');
        summary.failures++;
      }
    }
    if (failure) throw failure;
  }

  step = 'edit';
  const changed = await write('edit');
  check(changed.previous === initial.post && changed.post !== initial.post
    && changed.identity === initial.identity && changed.key === initial.key);
  step = 'revisedIndex';
  const lastReader = user(root, start + count - 1);
  check((await fresh('revised', lastReader)).post === changed.post);
  metrics.readers++;
  metrics.revised = true;
  summary.verified++;
  step = 'withdraw';
  const removal = await write('withdraw');
  check(removal.previous === changed.post && removal.key === initial.key && removal.identity === initial.identity);
  step = 'removedIndex';
  check((await fresh('removed', lastReader)).removed);
  metrics.removed = true;
  check(metrics.readers === count - 2 && summary.verified === start + count);
  check(fleet.origins.every((_, i) => fleet.alive(i) === (i >= first)));
}

async function main() {
  const { assistantRoot, serverRoot } = roots();
  const api = await import(pathToFileURL(join(assistantRoot, 'assistant/index.mjs')).href);
  process.umask(0o077);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-peel-')));
  const fleet = createFleet({ root, serverRoot });
  const visits = createVisits({ assistantRoot, fleet });
  const context = { fleet, api, root, visits, identities: new Set() };
  let interrupted = false;
  function cancel() {
    interrupted = true;
    void visits.close().catch(() => {});
    void fleet.close().catch(() => {});
  }
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  const timeout = setTimeout(cancel, 180_000);
  try {
    step = 'startup';
    await fleet.start();
    for (let number = 0; number < layers.length; number++) await round(context, number);
    step = 'allStopped';
    await fleet.close();
    check(fleet.origins.every((_, i) => !fleet.alive(i)));
    step = 'noEntry';
    const none = await visits.run('isolated', fleet.origins[14], join(root, 'user-99'));
    check(none.isolated && summary.verified === summary.planned && !interrupted);
    summary.noEntry = true;
  } finally {
    clearTimeout(timeout);
    const closing = await Promise.allSettled([visits.close(), fleet.close()]);
    rmSync(root, { recursive: true, force: true });
    summary.cleaned = true;
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (interrupted) throw new Error('INTERRUPTED');
    check(closing.every(result => result.status === 'fulfilled'));
  }
}

try {
  await main();
} catch (error) {
  if (!summary.failures) summary.failures++;
  summary.failedAt = step;
  // Never print a remote or system diagnostic, even on a failed startup.
  const safe = /^(?:START|IMPORT|JOIN|FIND|REMOVAL|RESOLVE|HOST|PAIR|PUBLISH|ASK|RECEIVE|ANSWER|CONFIRM|WORKER)_(?:INVALID_INPUT|INVALID_RECORD|CAPACITY|UNAVAILABLE|CONFLICT|UNSUPPORTED|FAILED|TIMEOUT|EXITED)$/;
  summary.reason = safe.test(error.message) || ['MISMATCH', 'INTERRUPTED'].includes(error.message)
    ? error.message : 'INCOMPLETE';
  process.exitCode = 1;
}
summary.unverified = summary.planned - summary.verified;
console.log(JSON.stringify(summary));
