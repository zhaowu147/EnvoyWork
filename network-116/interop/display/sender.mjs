// A new restricted assistant for each question, including the control. The
// witness pin is pre-approved. No candidate or route is supplied by the host.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let phase = 'open';

async function attempt({ a, b, index, pin, marker, until, folder, signature }) {
  const api = await import(pathToFileURL(join(process.cwd(), 'assistant/index.mjs')).href);
  await using stack = new AsyncDisposableStack();
  const sources = await api.connectPair(a, { allowPeer: (peer, node) => node === a && peer === b });
  const host = await api.openHost({ path: join(folder, 'host.db'), create: true });
  stack.defer(() => host.close());
  const office = api.openPostbox({
    host, channels: [sources.local, sources.remote], create: true, path: join(folder, 'office.db'),
  });
  stack.defer(() => office.close());
  assert.equal((await office.reserve(until)).sites.length, 2);
  phase = 'first_lookup';
  const network = await api.joinNetwork(index, {
    displays: [pin], allowNode: node => node === index,
  });
  const page = await network.lookup({ terms: ['contactable'], limit: 1 });
  const [record] = page.records;
  assert.ok(page.status === 'found' && page.records.length === 1 && record.signature === signature);
  assert.equal(record.body.contact.sites.length, 2);
  const display = page.evidence[0].display;
  assert.ok(display.at <= Date.now() && display.until > Date.now());
  const scope = '合成咨询';
  let previews = 0;
  const chat = api.createChat({
    ...sources, office,
    authorize(preview) {
      previews++;
      return preview.action === 'ask' && preview.to === record.body.owner
        && preview.basis.signature === signature && preview.scope === scope && preview.text === marker;
    },
  });
  const run = once(process, 'message', { signal: AbortSignal.timeout(6000) });
  process.send({ ready: true, at: display.at, seen: Date.now() });
  const [go] = await run;
  assert.equal(go, true);
  assert.ok(Date.now() < display.until);
  phase = 'ask';
  try {
    // This is the returned object itself. No resolve, replacement post or
    // extra read before the real automatic checks inside chat.ask.
    const sent = await chat.ask({ record, scope, text: marker, until: until - 60_000 });
    assert.equal(sent.status, 'stored');
    assert.equal(sent.copies, 2);
    assert.equal(previews, 1);
    return { status: 'stored', previews, copies: sent.copies, mid: sent.mid, thread: sent.thread };
  } catch (error) {
    if (error.code !== 'UNAVAILABLE') throw error;
    assert.equal(previews, 0);
    assert.deepEqual(office.list(), []);
    return { status: 'unavailable', previews };
  }
}

if (import.meta.main) {
  try {
    const [settings] = await once(process, 'message');
    process.send(await attempt(settings));
  } catch {
    process.send({ failed: phase });
  } finally {
    process.disconnect();
  }
}

// The only IPC identifiers used by the parent are the positive control's
// fresh message identifiers. They are matched to receipt and never reported.
export async function sender(assistant, root, name, input, onReady) {
  const folder = join(root, name);
  mkdirSync(folder, { mode: 0o700 });
  const child = fork(import.meta.filename, [], {
    env: {}, cwd: assistant, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [
      '--permission', '--allow-fs-read=' + assistant, '--allow-fs-read=' + import.meta.filename,
      '--allow-fs-read=' + folder, '--allow-fs-write=' + folder,
    ],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  const closed = once(child, 'close');
  const reply = async message => {
    const received = once(child, 'message', { signal: AbortSignal.timeout(12_000) });
    child.send(message);
    const [data] = await Promise.race([received, closed]);
    assert.ok(data && !data.failed);
    return data;
  };
  try {
    const ready = await reply({ ...input, folder });
    assert.equal(ready.ready, true);
    onReady(ready);
    const result = await reply(true);
    assert.deepEqual(await closed, [0, null]);
    return result;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}
