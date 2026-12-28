// The durable head stays in states. Only the most recent transitions need
// their own minimal records. Only the derived tree follows the SQLite commit.
import { createDisplayTree } from '../core/display.mjs';
import { feedItem } from '../core/feed.mjs';
import { copyFields } from '../core/wire.mjs';

const retention = 65_536;
const pageSize = 32;

export const feedSchema = Object.freeze([
  'CREATE UNIQUE INDEX latest ON states(seq)',
  'CREATE INDEX deadlines ON states(due) WHERE due IS NOT NULL',
  `CREATE TABLE feed (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), publicKey TEXT NOT NULL,
    tip INTEGER NOT NULL CHECK(tip BETWEEN 0 AND 9007199254740991)
  ) STRICT`,
  `CREATE TABLE events (
    seq INTEGER PRIMARY KEY CHECK(seq>0), token TEXT NOT NULL, kind TEXT NOT NULL,
    fingerprint TEXT, expiresAt INTEGER,
    CHECK(kind IN ('pending','confirmed','expired','conflict','withdrawn')),
    CHECK((kind='confirmed')=(fingerprint IS NOT NULL)),
    CHECK(expiresAt IS NULL OR (kind='confirmed' AND expiresAt>0))
  ) STRICT`,
]);

function position(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function cursor(value, requireState) {
  let input;
  try {
    input = copyFields(value, ['mode', 'after', 'base']);
  } catch {
    requireState(false, 'INVALID_INPUT');
  }
  const { mode, after, base } = input;
  requireState(position(after) && position(base), 'INVALID_INPUT');
  if (mode === 'delta') requireState(base === 0, 'INVALID_INPUT');
  else requireState(mode === 'snapshot' && ((after === 0 && base === 0)
    || (after > 0 && after < base)), 'INVALID_INPUT');
  return input;
}

export function bindFeed(db, key, fresh, requireState) {
  if (fresh) db.prepare('INSERT INTO feed VALUES(1,?,0)').run(key);
  const progress = db.prepare('SELECT tip FROM feed WHERE singleton=1 AND publicKey=?');
  const tip = progress.get(key)?.tip;
  requireState(position(tip));
  // Opening already verifies the schema and counts the retained states.
  // Each committed local revision contributes exactly one group sequence.
  const states = db.prepare('SELECT sum(revision) AS total, max(seq) AS last FROM states').get();
  const events = db.prepare('SELECT count(*) AS n, min(seq) AS first, max(seq) AS last FROM events').get();
  requireState((states.total ?? 0) === tip && (states.last ?? 0) === tip
    && events.n === Math.min(tip, retention) && (events.last ?? 0) === tip
    && (!tip || events.first === tip - events.n + 1));

  const advance = db.prepare(`UPDATE feed SET tip=tip+1
    WHERE singleton=1 AND publicKey=? AND tip<9007199254740991 RETURNING tip`);
  const insert = db.prepare('INSERT INTO events VALUES(?,?,?,?,?)');
  const prune = db.prepare('DELETE FROM events WHERE seq=?');
  const deadlines = db.prepare(`SELECT owner,id FROM states
    WHERE due<=? ORDER BY due LIMIT ?`);
  const changes = db.prepare(`SELECT seq,token,kind,fingerprint,expiresAt FROM events
    WHERE seq>? ORDER BY seq LIMIT ?`);
  const current = db.prepare(`SELECT seq,owner,id,kind,head,other FROM states
    WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?`);

  function append(kind, head) {
    const seq = advance.get(key)?.tip;
    requireState(seq !== undefined, 'CAPACITY');
    const item = feedItem(seq, kind, head);
    if (seq > retention) requireState(prune.run(seq - retention).changes === 1);
    insert.run(seq, item.token, kind, item.fingerprint, item.expiresAt);
    return item;
  }

  function page(value, now, expire, decode) {
    const { mode, after, base } = cursor(value, requireState);
    for (const row of deadlines.all(now, pageSize)) expire(row);
    const tip = progress.get(key)?.tip;
    requireState(position(tip));
    requireState(after <= tip && base <= tip, 'CONFLICT');
    const delta = mode === 'delta';
    const start = delta ? after : base || tip;
    if (tip - start > retention) {
      return { base, tip, next: after, more: false, reset: true, items: [] };
    }
    if (delta) {
      const items = changes.all(after, pageSize).map(row => ({ ...row }));
      requireState(items.length === Math.min(tip - after, pageSize)
        && items.every((item, i) => item.seq === after + i + 1));
      const next = after + items.length;
      return { base, tip, next, more: next < tip, reset: false, items };
    }

    // Changes that move a key past the baseline are covered by its suffix.
    // Reading one extra row avoids claiming another page just because a
    // formerly visible tail has moved out of range.
    const rows = current.all(after, start, pageSize + 1);
    const more = rows.length > pageSize;
    const items = rows.slice(0, pageSize).map(row => feedItem(row.seq, row.kind, decode(row).head));
    const next = more ? items.at(-1).seq : start;
    return { base: start, tip, next, more, reset: false, items };
  }

  return { append, page, buildDisplay: pair => buildDisplay(db, pair, tip, requireState) };
}

// Rebuild exactly once under the witness's exclusive lock, from current
// rows rather than the truncated history. An elapsed deadline alone does
// not change the committed set. The regular expiry path will append an event.
function buildDisplay(db, pair, tip, requireState) {
  let tree, root;
  let failure = 'UNAVAILABLE';

  function discard(error) {
    tree = undefined;
    root = undefined;
    failure = error?.code === 'CAPACITY' ? 'CAPACITY' : 'UNAVAILABLE';
  }

  function* confirmed() {
    const rows = db.prepare("SELECT seq,owner,id,head FROM states WHERE kind='confirmed'");
    for (const row of rows.iterate()) {
      const head = JSON.parse(row.head);
      requireState(row.seq <= tip && head.pair === pair && head.owner === row.owner && head.id === row.id);
      yield feedItem(row.seq, 'confirmed', head);
    }
  }

  try {
    tree = createDisplayTree();
    tree.load(confirmed());
    root = tree.root();
  } catch (error) {
    discard(error);
  }

  function committed(items) {
    if (!tree || !items.length) return;
    // This work follows COMMIT. A failure must disable all root responses,
    // never report a failed withdrawal or hide an already committed event.
    try {
      for (const item of items) {
        requireState(item.seq === tip + 1);
        tree.set(item);
        tip = item.seq;
      }
      root = tree.root();
    } catch (error) {
      discard(error);
    }
  }

  function ready() {
    requireState(tree && root, failure);
  }

  function at(expected) {
    if (tree && expected !== tip) discard();
    ready();
    return root;
  }

  return { committed, ready, at, close: discard };
}
