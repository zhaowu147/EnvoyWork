import { createHash } from 'node:crypto';
import { verifyHead, verifyPost } from '../../core/index.mjs';
import { verifyPortable } from '../../core/portable.mjs';

const maxHeads = 16_384;

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

// Match the 116 directory's literal comparison, independently of its index.
// Keep the signed values untouched. A term must occur in one whole field.
export function normalize(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

export function matches(body, words) {
  const text = normalize(body.text);
  const keywords = body.keywords.map(normalize);
  const textTerms = [];
  const keywordTerms = [];
  for (const [index, word] of words.entries()) {
    const inText = text.includes(word);
    const inKeywords = keywords.some(keyword => keyword.includes(word));
    if (!inText && !inKeywords) return null;
    if (inText) textTerms.push(index);
    if (inKeywords) keywordTerms.push(index);
  }
  return { textTerms, keywordTerms };
}

// One directory or one fixed pair. Keep only version evidence, never the queries or
// the bodies. At capacity refuse new identifiers instead of dropping a known
// withdrawal or allowing an older signed record back in.
export function createHistory(pair, heads = new Map()) {
  return historyFor(pair, heads, verifyPost);
}

// Portable versions share one owner/ID namespace across approved indexes.
// Its evidence never participates in standalone or paired decisions.
export function createPortableHistory() {
  return historyFor(undefined, new Map(), verifyPortable);
}

function historyFor(pair, heads, verify) {
  // A joined reader may share one bounded map across independent groups
  // and fresh connections. A post ID is meaningful only inside its group.
  const headKey = (owner, id) => digest([pair ?? null, owner, id]);

  function current(item) {
    const { key, head, record } = item;
    if (heads.get(key) !== head || head.blocked || head.withdrawn) return false;
    const { expiresAt } = record.body;
    if (expiresAt !== null && expiresAt <= Date.now()) head.blocked = 'expired';
    return !head.blocked;
  }

  // A valid but superseded row can be skipped without treating its siblings
  // as a malformed batch. Verify once and keep inspect's original contract.
  function inspectRead(record, expected, report) {
    let body;
    try {
      body = verify(record);
    } catch {
      return null;
    }
    if (body.pair !== pair) return null;
    if (expected && (body.owner !== expected.owner || body.id !== expected.id)) return null;
    // The paired signature covers this exact digest of verifyPost's sorted
    // body. A verified head can therefore advance the same evidence without
    // ever supplying a displayable record.
    const saved = remember(body, digest(body), report);
    const item = saved && { ...saved, record: { body, signature: record.signature } };
    return { action: body.action, item };
  }

  function inspect(record, expected, report) {
    return inspectRead(record, expected, report)?.item ?? null;
  }

  function remember(body, fingerprint, report) {
    const { owner, id, version } = body;
    const key = headKey(owner, id);
    let head = heads.get(key);
    if (body.action === 'withdraw') {
      // At capacity unseen keys can never be adopted. Still allow callers to
      // recognize a valid withdrawal without evicting any existing evidence.
      if (!head?.withdrawn && (head || heads.size < maxHeads)) heads.set(key, { withdrawn: true });
      return { key, head: heads.get(key) ?? { withdrawn: true } };
    }
    if (!head && heads.size >= maxHeads) {
      report?.('CAPACITY');
      return null;
    }
    if (head?.withdrawn || (head && version < head.version)) return null;

    // A valid newer version supersedes the old one even if it no longer matches.
    if (!head || version > head.version) {
      head = { version, fingerprint, blocked: false };
      if (verify === verifyPortable) head.expiresAt = body.expiresAt;
      heads.set(key, head);
    } else if (head.fingerprint !== fingerprint) {
      head.blocked = 'conflict';
    }
    if (body.expiresAt !== null && body.expiresAt <= Date.now()) head.blocked = 'expired';
    return { key, head };
  }

  function observeHead(input, expected, report) {
    const head = verifyHead(input);
    if (head.pair !== pair || head.owner !== expected.owner || head.id !== expected.id) return null;
    remember(head, head.digest, report);
    return head;
  }

  function observe(record, expected, report) {
    const item = inspect(record, expected, report);
    return item && current(item) ? item : null;
  }

  const known = ({ owner, id }) => heads.get(headKey(owner, id));
  return { inspect, inspectRead, observe, observeHead, known, current };
}
