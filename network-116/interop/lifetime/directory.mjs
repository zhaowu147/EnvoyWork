import assert from 'node:assert/strict';
import { createOwner, pairId, signPost, verifyHead, verifyPost } from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { openMeshIndex } from '../../directory/mesh.mjs';
import { elapsed, pages } from './measure.mjs';

const node = 'http://127.0.0.1:8101';
const peer = 'http://127.0.0.1:8102';
const pair = pairId(node, peer);
const month = 30 * 86_400_000;
const filler = 'Synthetic material for a directory storage test. '.repeat(45);

function publication(identity, i, expiresAt, version = 1) {
  const prefix = '京都民宿 #' + i + ' revision ' + version + ' ';
  return signPost({
    action: 'publish', owner: identity.owner, id: String(i), version, pair,
    text: prefix + filler.slice(0, 2048 - Buffer.byteLength(prefix)),
    keywords: [expiresAt === null ? 'longterm' : 'shortterm', 'sample-' + i],
    audience: 'public', expiresAt, contact: false,
  }, identity.privateKey);
}

function snapshot(path) {
  return pages(path, db => {
    const { retained, active } = db.prepare('SELECT retained,active FROM catalog').get();
    const totals = db.prepare(`SELECT count(*) AS rows,
      count(*) FILTER(WHERE state='active') AS live,
      count(*) FILTER(WHERE state='withdrawn') AS withdrawals,
      count(*) FILTER(WHERE state='expired' AND payload IS NULL AND proof IS NOT NULL) AS expiredHeads,
      coalesce(sum(length(CAST(payload AS BLOB))),0) AS payloadBytes,
      coalesce(sum(length(CAST(proof AS BLOB))),0) AS proofBytes
      FROM entries JOIN snapshots USING(slot)`).get();
    assert.ok(retained === totals.rows && active === totals.live);
    assert.ok(retained === active + totals.withdrawals + totals.expiredHeads);
    return totals;
  });
}

// Paired directories persist a feed epoch. The separate mesh store owns
// the node signing key. Verify a fresh card with that same key on restart.
function checkNode(path, existing) {
  const index = openMeshIndex({ path, existing });
  try {
    const at = Date.now();
    const card = index.signCard({
      v: 1, node, peer, key: index.key, epoch: index.peopleEpoch, at, until: at + 300_000,
      mailKey: null, neighbors: [],
    });
    return verifyCard(card, node).key;
  } finally {
    index.close();
  }
}

// Verify each retained identifier exactly once, after the bounded sweeps finish.
// A page may otherwise move a just-expired item to the end of the state lane.
async function checkEvidence(directory, epoch, expected, pause) {
  const seen = new Set();
  const counts = { active: 0, expired: 0, withdrawn: 0 };
  for (const lane of ['withdraw', 'state']) {
    let after = 0;
    const maxPages = Math.ceil(expected.size / 32);
    for (let n = 0; n < maxPages; n++) {
      const page = directory.changes({ lane, after, limit: 32 });
      assert(page.epoch === epoch && (!page.more || (page.next > after && page.items.length === 32)));
      for (const item of page.items) {
        const body = item.expired ? verifyHead(item.expired) : verifyPost(item.record);
        const signature = item.expired?.signature ?? item.record.signature;
        const state = item.expired ? 'expired' : body.action === 'withdraw' ? 'withdrawn' : 'active';
        const current = expected.get(body.id);
        assert(current?.signature === signature);
        assert.equal(state, current.expiresAt && current.expiresAt <= Date.now() ? 'expired' : current.state);
        assert(body.pair === pair && (state === 'withdrawn') === (lane === 'withdraw'));
        assert(!seen.has(body.id));
        seen.add(body.id);
        counts[state]++;
        if (seen.size % 100 === 0) await pause();
      }
      if (!page.more) break;
      assert(n + 1 < maxPages);
      after = page.next;
    }
  }
  assert(seen.size === expected.size);
  return counts;
}

export async function measureDirectory({ path, meshPath, advance, pause }) {
  const identities = [];
  const expected = new Map();
  const deadline = Date.now() + month;
  const result = {};
  // Existing-only mode owns an exclusive lock. Observe pages only after
  // closing that handle. Keep the extra sampling restarts outside timings.
  function sample(start, counts, reopen = true) {
    const elapsedMs = elapsed(start);
    directory.close();
    directory = undefined;
    const step = { ...counts, elapsedMs, ...snapshot(path) };
    if (reopen) directory = openDirectory({ path, pair, existing: true });
    return step;
  }
  const identity = i => identities[Math.floor(i / 20)];
  const key = i => ({ owner: identity(i).owner, id: String(i) });
  let directory;

  function submit(record) {
    const { action, id, version, expiresAt } = record.body;
    const state = action === 'withdraw' ? 'withdrawn' : 'active';
    const receipt = directory.submit(record);
    assert(receipt.status === (state === 'withdrawn' ? 'withdrawn' : 'stored'));
    assert(receipt.version === version && receipt.id === id && receipt.owner === record.body.owner);
    expected.set(id, { state, expiresAt, signature: record.signature });
  }

  async function fill(first, end, until) {
    for (let i = first; i < end; i++) {
      if (i % 20 === 0) identities.push(createOwner());
      // The first short-lived group gets an earlier deadline in revision two.
      const expiresAt = i >= 500 && i < 520 ? deadline + month : until;
      submit(publication(identity(i), i, expiresAt));
      if ((i + 1) % 100 === 0) await pause();
    }
  }

  try {
    const nodeKey = checkNode(meshPath, false);
    directory = openDirectory({ path, pair });
    const epoch = directory.changes({ lane: 'state', after: 0, limit: 1 }).epoch;
    const session = directory.peopleEpoch;
    result.empty = snapshot(path);
    let start = performance.now();
    await fill(0, 500, null);
    await fill(500, 1100, deadline);
    result.seed = { longTerm: 500, shortTerm: 600, elapsedMs: elapsed(start), ...snapshot(path) };

    start = performance.now();
    const old = [0, 20, 500].map(i => directory.read(key(i)).record);
    for (let i = 0; i < 20; i++) {
      submit(publication(identity(i), i, null, 2));
      submit(signPost({ action: 'withdraw', ...key(i + 20), version: 2, pair },
        identity(i + 20).privateKey));
      submit(publication(identity(i + 500), i + 500, deadline, 2));
    }
    const changeMs = elapsed(start);
    const query = { terms: ['shortterm'], limit: 2 };
    const { cursor } = directory.search(query);
    assert(cursor && directory.search({ ...query, cursor }).records.length === 2);
    directory.close();
    directory = undefined;
    result.changes = { edits: 40, withdrawals: 20, elapsedMs: changeMs, ...snapshot(path) };

    start = performance.now();
    directory = openDirectory({ path, pair, existing: true });
    const openMs = elapsed(start);
    assert(directory.peopleEpoch !== session);
    assert(directory.changes({ lane: 'state', after: 0, limit: 1 }).epoch === epoch);
    assert.throws(() => directory.search({ ...query, cursor }), { code: 'INVALID_INPUT' });
    for (const record of old) assert.throws(() => directory.submit(record), { code: 'CONFLICT' });
    for (const i of [0, 20, 500]) {
      const read = directory.read(key(i));
      assert(read.status === (i === 20 ? 'withdrawn' : 'active'));
      assert(verifyPost(read.record).version === 2 && read.record.signature === expected.get(String(i)).signature);
    }
    result.reopen = sample(start, { openMs, rejectedStaleVersions: 3, rejectedCursors: 1, verifiedVersions: 3 });

    advance(month);
    start = performance.now();
    assert(directory.search(query).records.length === 0);
    // Eight rows per committed sweep, including the first search above.
    for (let n = 1; n < 75; n++) {
      const read = directory.read(key(500 + n));
      assert(read.status === 'expired' && read.record === null);
    }
    result.cleanup = sample(start, { sweeps: 75, expired: 600 });
    assert.ok(result.cleanup.live === 480 && result.cleanup.expiredHeads === 600);
    await pause();

    start = performance.now();
    // This older revision would still be live for another month.
    for (const record of old) directory.merge({ record });
    assert(directory.read(key(500)).status === 'expired');
    assert(directory.read(key(20)).status === 'withdrawn');
    const verified = await checkEvidence(directory, epoch, expected, pause);
    result.evidence = sample(start, { ...verified, ignoredReplays: 3 });

    start = performance.now();
    await fill(1100, 1700, Date.now() + month);
    assert(directory.search(query).records.length === 2 && expected.size === 1700);
    result.refill = sample(start, { added: 600, retained: expected.size }, false);
    assert.ok(result.refill.rows === expected.size && result.refill.live === 1080);
    assert.ok(checkNode(meshPath, true) === nodeKey);
    result.nodeIdentityVerified = true;
    return result;
  } finally {
    directory?.close();
  }
}
