// Fresh assistant process. Only the staged package and this file are readable.
// The host permits the index alone, so a hidden fallback cannot pass this check.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { origin, displays, expected } = JSON.parse(readFileSync(0, 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
const entry = pathToFileURL(join(process.cwd(), 'assistant/index.mjs'));
const { joinNetwork } = await import(entry.href);
for (const path of ['/', '/agent/v1/SKILL.md', '/mcp']) {
  const network = await joinNetwork(origin + path, { displays, allowNode: node => node === origin });
  for (const method of ['lookup', 'find']) {
    const query = method === 'find' ? { must: [['sample']] } : { terms: ['sample'] };
    const page = await network[method](query);
    assert.ok(page.status === 'found' && page.node === origin && page.scope === 'mesh');
    assert.ok(page.records.length === expected.length && page.evidence.length === expected.length);
    const remaining = new Set(expected);
    for (const [i, record] of page.records.entries()) {
      assert.ok(remaining.delete(record.signature));
      assert.ok(page.evidence[i].display?.until > Date.now());
    }
    assert.equal(remaining.size, 0);
  }
}
