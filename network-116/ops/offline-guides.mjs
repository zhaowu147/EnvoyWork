// Source-tree utility only. Render the same site descriptions as the gateway
// without starting a listener, contacting a peer, or writing a private key.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const origins = ['https://a.example', 'https://b.example'];

export async function writeExamples(server, destination) {
  const load = name => import(pathToFileURL(join(server, name)).href);
  const { createSite } = await load('gateway/site.mjs');
  const { pairId } = await load('core/index.mjs');
  const { openDirectory } = await load('directory/index.mjs');
  const { openMeshIndex } = await load('directory/mesh.mjs');
  const { openMailbox } = await load('mailbox/index.mjs');
  const pair = pairId(...origins);
  for (const [i, node] of origins.entries()) {
    using stores = new DisposableStack();
    const db = openDirectory({ path: ':memory:', pair });
    stores.defer(() => db.close());
    const index = openMeshIndex({ path: ':memory:' });
    stores.defer(() => index.close());
    const mailbox = openMailbox({ path: ':memory:' });
    stores.defer(() => mailbox.close());
    const peer = origins[1 - i];
    const site = createSite(node, [], peer, db.peopleEpoch, mailbox.key, { index, neighbors: [] }, true);
    const { description, fullDescription } = site();
    const folder = join(destination, i ? 'b' : 'a');
    mkdirSync(folder, { mode: 0o700 });
    for (const [name, guide] of [['SKILL.md', description.guide], ['SKILL.full.md', fullDescription.guide]]) {
      if (/\p{Script=Han}/u.test(guide)) throw new Error('English guide unavailable');
      writeFileSync(join(folder, name), guide, { flag: 'wx', mode: 0o600 });
    }
  }
}

if (import.meta.main) {
  const destination = mkdtempSync(join(tmpdir(), 'ew116-guides-'));
  try {
    await writeExamples(dirname(import.meta.dirname), destination);
    console.log(destination);
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}
