// Manual local measurement. Use the normal G6 writers, G7 tree and signing
// boundary. No HTTP, network traffic, prebuilt database or persisted fixture.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempDisposableSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDisplayTree, verifyDisplay } from '../../core/display.mjs';
import { verifyFeed } from '../../core/feed.mjs';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openFeedSigner } from '../feed-http.mjs';
import { openStore } from '../store.mjs';

const rows = 4096;
const ms = value => Math.round(value * 1000) / 1000;
const size = value => Buffer.byteLength(JSON.stringify(value));

function measure() {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'ew-g7-rebuild-'));
  let db;
  try {
    const path = join(tmp.path, 'temporary.sqlite');
    const file = join(tmp.path, 'identity');
    const key = createOwner().privateKey;
    writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const signer = openFeedSigner(file, path);
    const config = {
      path, feedKey: signer.key, node: 'http://127.0.0.1:19203',
      a: 'http://127.0.0.1:19201', b: 'http://127.0.0.1:19202',
    };
    db = openStore({ ...config, mode: 'create' });
    const { pair, stamp, node } = db;
    const pin = { pair, stamp, node, key: signer.key };
    const { owner, privateKey } = createOwner();
    function change(n, version) {
      const head = toHead(signPost({
        pair, owner, id: String(n), version, action: 'publish', text: 'fixture',
        audience: 'public', expiresAt: null, contact: false, keywords: [],
      }, privateKey));
      assert.ok(db.reconcile(head, version - 1, [head, head]));
    }
    function read(after) {
      const request = { pair, stamp, nonce: randomBytes(16).toString('base64url'), mode: 'delta', after, base: 0 };
      const start = performance.now();
      const reply = signer.respond(db, request, true);
      const elapsed = performance.now() - start;
      const page = verifyFeed(pin, request, reply.page);
      const seal = verifyDisplay(pin, reply.seal);
      assert.ok(page.tip === seal.tip && page.at === seal.at && !page.more && !page.reset);
      return { elapsed, page, root: seal.root, bytes: size(reply), pageBytes: size(reply.page) };
    }
    for (let i = 0; i < rows; i++) change(i, 1);
    // Establish an independent reference from G6, outside the timed rebuild.
    const expected = createDisplayTree();
    function* view() {
      for (let after = 0; after < rows; after += 32) {
        yield* db.feed({ mode: 'delta', after, base: 0 }).items;
      }
    }
    expected.load(view());
    db.close();
    const start = performance.now();
    db = openStore({ ...config, mode: 'existing', displayRoots: true });
    const openMs = ms(performance.now() - start);
    const idle = read(rows);
    assert.ok(idle.root === expected.root() && !idle.page.items.length);
    const samples = Array.from({ length: 64 }, () => read(rows).elapsed).sort((a, b) => a - b);
    const update = performance.now();
    for (let i = 0; i < 32; i++) change(i, 2);
    const update32Ms = ms(performance.now() - update);
    const full = read(rows);
    assert.equal(full.page.items.length, 32);
    for (const item of full.page.items) expected.set(item);
    assert.ok(full.root === expected.root() && full.root !== idle.root);
    return {
      rows, openMs, idleSamples: samples.length, idleP95Ms: ms(samples[60]),
      update32Ms, idleBytes: idle.bytes, fullBytes: full.bytes,
      sealEnvelopeBytes: full.bytes - full.pageBytes, fileBytes: statSync(path).size,
    };
  } finally {
    try { db?.close(); } finally { tmp.remove(); }
  }
}

try {
  console.log(JSON.stringify(measure()));
} catch {
  console.error(JSON.stringify({ failed: 1 }));
  process.exitCode = 1;
}
