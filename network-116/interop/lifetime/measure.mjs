import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

export function elapsed(start) {
  return +(performance.now() - start).toFixed(3);
}

// Observe committed files between synchronous operations. The main file can
// keep its high-water length even when whole pages are available internally.
export function pages(path, counts) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const pageBytes = db.prepare('PRAGMA page_size').get().page_size;
    const pages = db.prepare('PRAGMA page_count').get().page_count;
    const freePages = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const fileBytes = statSync(path).size;
    assert.ok(fileBytes === pages * pageBytes && freePages <= pages);
    const reusableBytes = pageBytes * freePages;
    return {
      fileBytes, pageBytes, pages, freePages, reusableBytes, usedPageBytes: fileBytes - reusableBytes,
      ...counts?.(db),
    };
  } finally {
    db.close();
  }
}
