// Manual retention check. Each transition commits through the real store.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOwner, signPost, toHead } from '../../core/index.mjs';
import { openStore } from '../store.mjs';

const retained = 65_536;
const width = 32;

function expectReset(page, after, tip) {
  assert.equal(page.tip, tip);
  assert.equal(page.reset, true);
  assert.equal(page.next, after);
  assert.equal(page.more, false);
  assert.equal(page.items.length, 0);
}

function exercise(options) {
  let store = openStore({ ...options, mode: 'create' });
  try {
    const { stamp, pair } = store;
    const { owner, privateKey } = createOwner();
    const delta = after => store.feed({ mode: 'delta', after, base: 0 });
    const snapshot = (after = 0, base = 0) => store.feed({ mode: 'snapshot', after, base });
    function head(id, fields) {
      return toHead(signPost({ pair, owner, id, version: 1, ...fields }, privateKey));
    }

    // Leave a real second snapshot page even after the changing key moves.
    for (let i = 1; i <= width + 1; i++) {
      store.observe(head('closed-' + i, { action: 'withdraw' }));
    }
    const key = { pair, owner, id: 'changing' };
    const publication = {
      action: 'publish', text: 'sample', keywords: [], audience: 'public',
      contact: false, expiresAt: null,
    };
    const active = head(key.id, publication);
    store.observe(active);
    const first = snapshot();
    const { base, next } = first;
    assert.equal(base, width + 2);
    assert.equal(next, width);
    assert.equal(first.more, true);
    assert.equal(first.items.length, width);
    assert.ok(first.items.every((item, i) => item.kind === 'withdrawn' && item.seq === i + 1));

    // The changing key starts pending at revision 1. Odd transitions confirm
    // it, even transitions record a live negative reply from both sites.
    function change(step) {
      const confirm = step % 2 === 1;
      const result = store.reconcile(key, step, confirm ? [active, active] : [null, null]);
      assert.equal(Boolean(result), confirm);
    }
    for (let step = 1; step <= retained; step++) {
      change(step);
      const tip = base + step;
      if (tip === retained) {
        const page = delta(0);
        assert.equal(page.reset, false);
        assert.equal(page.tip, tip);
        assert.equal(page.items[0].seq, 1);
      }
      if (tip === retained + 1) expectReset(delta(0), 0, tip);
    }

    const tail = snapshot(next, base);
    assert.equal(tail.reset, false);
    assert.equal(tail.more, false);
    assert.equal(tail.next, base);
    assert.equal(tail.items.length, 1);
    assert.equal(tail.items[0].seq, width + 1);
    assert.equal(tail.items[0].kind, 'withdrawn');
    expectReset(delta(base - 1), base - 1, base + retained);
    let pages = 0;
    for (let after = base; after < base + retained; after += width) {
      const page = delta(after);
      assert.equal(page.tip, base + retained);
      assert.equal(page.reset, false);
      assert.equal(page.next, after + width);
      assert.equal(page.more, page.next < page.tip);
      assert.equal(page.items.length, width);
      for (const [i, item] of page.items.entries()) {
        assert.equal(item.seq, after + i + 1);
        assert.equal(item.kind, i % 2 === 0 ? 'confirmed' : 'pending');
      }
      pages++;
    }

    change(retained + 1);
    const tip = base + retained + 1;
    function verifyCutoff() {
      expectReset(snapshot(next, base), next, tip);
      expectReset(delta(base), base, tip);
      const earliest = delta(base + 1);
      assert.equal(earliest.reset, false);
      assert.equal(earliest.items[0].seq, base + 2);
      const rebuilt = snapshot();
      assert.equal(rebuilt.base, tip);
      assert.equal(rebuilt.more, true);
      assert.deepEqual(rebuilt.items, first.items);
      const end = snapshot(rebuilt.next, rebuilt.base);
      assert.equal(end.more, false);
      assert.equal(end.next, tip);
      assert.equal(end.items.length, 2);
      assert.equal(end.items[0].kind, 'withdrawn');
      assert.equal(end.items[0].seq, width + 1);
      assert.equal(end.items[1].kind, 'confirmed');
      assert.equal(end.items[1].seq, tip);
      assert.equal(delta(tip).items.length, 0);
    }
    verifyCutoff();
    store.close();
    store = openStore({ ...options, mode: 'existing' });
    assert.ok(store.stamp === stamp);
    store.observe(head('closed-1', { ...publication, version: 2 }));
    assert.equal(store.snapshot({ pair, owner, id: 'closed-1' }).kind, 'withdrawn');
    verifyCutoff();
    store.close();
    store = openStore({ ...options, mode: 'existing', displayRoots: true });
    assert.ok(store.stamp === stamp);
    const reset = store.displayFeed({ mode: 'delta', after: base, base: 0 });
    expectReset(reset.page, base, tip);
    assert.ok(reset.root === null);
    const complete = store.displayFeed({ mode: 'delta', after: tip, base: 0 });
    assert.ok(complete.page.tip === tip && !complete.page.reset && complete.root);
    return { retained, tip, pages, withdrawals: width + 1, reopens: 2 };
  } finally {
    store.close();
  }
}

function main() {
  const folder = mkdtempSync(join(tmpdir(), 'ew-feed-limit-'));
  try {
    const path = join(folder, 'store.sqlite');
    const start = performance.now();
    const result = exercise({
      path, feedKey: createOwner().owner,
      node: 'http://127.0.0.1:9100', a: 'http://127.0.0.1:9101', b: 'http://127.0.0.1:9102',
    });
    // Verify physical retention independently of the public page cutoff.
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const states = db.prepare('SELECT count(*) AS n FROM states').get().n;
      const events = db.prepare('SELECT count(*) AS n FROM events').get().n;
      assert.equal(states, result.withdrawals + 1);
      assert.equal(events, retained);
      const elapsedMs = Math.round(performance.now() - start);
      return { ...result, states, events, fileBytes: statSync(path).size, elapsedMs };
    } finally {
      db.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify(main()));
} catch {
  console.error(JSON.stringify({ failed: 1 }));
  process.exitCode = 1;
}
