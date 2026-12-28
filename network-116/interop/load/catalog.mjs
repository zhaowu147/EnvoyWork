// Build the samples once before launch. A large catalog is written through
// the selected release's directory API on one side only, never directly in SQL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { stageBaseline } from './baseline.mjs';

export async function runtime(root, config) {
  const current = resolve(import.meta.dirname, '../..');
  const { server, assistant } = config.g2 ? stageBaseline(root) : { server: current, assistant: current };
  const load = (folder, file) => import(pathToFileURL(join(folder, file)).href);
  return {
    server, api: await load(assistant, 'assistant/index.mjs'),
    core: await load(assistant, 'core/index.mjs'),
    directory: await load(server, 'directory/index.mjs'),
  };
}

export async function prepareCatalog(kit, folder, pair, config, signal) {
  const size = config.posts;
  using handles = new DisposableStack();
  let store;
  if (size > 10) {
    const settings = config.g3 ? { storeGuard: true, sessionLimit: 8192 } : {};
    store = kit.directory.openDirectory({ path: join(folder, 'directory.sqlite'), pair, ...settings });
    handles.defer(() => store.close());
  }
  const originals = new Map();
  const blocks = [];
  const probes = [randomUUID(), randomUUID(), randomUUID()];
  const expiresAt = Date.now() + 1800_000;
  for (let i = 0; i < size; i++) {
    if (i % 32 === 0) {
      await yieldTurn();
      signal.throwIfAborted();
    }
    if (i % 10 === 0) blocks.push({ all: randomUUID(), hot: randomUUID(), other: randomUUID() });
    const words = blocks.at(-1);
    const { owner, privateKey } = kit.core.createOwner();
    const text = words.all + ' ' + (i % 10 < 5 ? words.hot : words.other) + ' ';
    const record = kit.core.signPost({
      action: 'publish', owner, id: randomUUID(), pair, version: 1,
      audience: 'public', expiresAt, contact: false,
      text: text.padEnd(2048, '.'), keywords: i === size - 1 ? probes : [],
    }, privateKey);
    if (store) assert.equal(store.submit(record).status, 'stored');
    originals.set(owner, record);
  }
  assert.equal(originals.size, size);
  return { originals, blocks, probes, preloaded: Boolean(store) };
}
