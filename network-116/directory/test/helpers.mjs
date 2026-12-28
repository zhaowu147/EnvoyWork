import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwner, signPost } from '../../core/index.mjs';
import { openDirectory } from '../index.mjs';

export function author(id = 'inn', pair) {
  const { owner, privateKey } = createOwner();
  const key = { owner, id };
  const group = pair ? { pair } : {};
  function post(text, version = 1, options = {}) {
    return signPost({
      ...key, ...group, action: 'publish', version, text, keywords: [],
      expiresAt: null, audience: 'public', contact: false, ...options,
    }, privateKey);
  }
  function withdraw(version, item = id) {
    return signPost({ owner, id: item, ...group, action: 'withdraw', version }, privateKey);
  }
  return { key, post, withdraw };
}

export function open(t, pair) {
  const directory = openDirectory({ path: ':memory:', pair });
  t.after(() => directory.close());
  return directory;
}

export function diskFixture(t, pair) {
  const root = mkdtempSync(join(tmpdir(), 'ew116-directory-'));
  const path = join(root, 'directory.sqlite');
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  const peer = join(root, 'peer.sqlite');
  function open(file = path, options = { pair }) {
    const handle = openDirectory({ path: file, ...options });
    handles.push(handle);
    return handle;
  }
  return { path, peer, open };
}
