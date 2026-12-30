// Run with Node 24. The only destination is a fresh directory on this computer.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { connect, createFinder } from '../network-116/assistant/index.mjs';
import { createOwner, signPost } from '../network-116/core/index.mjs';
import { openDirectory } from '../network-116/directory/index.mjs';
import { createGateway } from '../network-116/gateway/index.mjs';

if (process.argv.length !== 2) throw new Error('Run node examples/discovery.mjs without arguments.');

using resources = new DisposableStack();
const folder = mkdtempSync(join(tmpdir(), 'envoywork-discovery-'));
resources.defer(() => rmSync(folder, { recursive: true }));
const directory = openDirectory({ path: join(folder, 'directory.sqlite') });
resources.defer(() => directory.close());

await using server = createGateway({ directory });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;

// This disposable author signs only the example post and its withdrawal.
const author = await connect(origin);
const { owner, privateKey } = createOwner();
const key = { owner, id: 'guesthouse-arrival' };
const post = signPost({
  ...key, action: 'publish', version: 1, audience: 'public', contact: false, expiresAt: null,
  keywords: ['translation'],
  text: 'I translate guesthouse arrival instructions from Japanese into English.\n'
    + 'One example is “After 9 p.m., use the side entrance under the blue lantern.”',
}, privateKey);
const published = await author.submit(post);
assert.equal(published.status, 'stored');
console.log('Published a display-only sample post in a local directory.');

// The finder needs no identity. It checks the signature and reads the post back.
const reader = await connect(origin);
const finder = createFinder({ channel: reader });
const query = { terms: ['guesthouse', 'translation'] };
const matches = await finder.find(query);
assert.equal(matches.status, 'found');
assert.ok(isDeepStrictEqual(matches.records, [post]), 'Expected the original signed post.');
console.log('Anonymous search for “guesthouse” and “translation” found 1 verified match.');
console.log(matches.records[0].body.text);

const withdrawal = signPost({ ...key, action: 'withdraw', version: 2 }, privateKey);
const receipt = await author.submit(withdrawal);
assert.equal(receipt.status, 'withdrawn');
const latest = await reader.read(key);
assert.equal(latest.status, 'withdrawn');
assert.ok(isDeepStrictEqual(latest.record, withdrawal), 'Expected the signed withdrawal.');

const after = await finder.find(query);
assert.equal(after.status, 'empty');
assert.equal(after.records.length, 0);
console.log('After withdrawal, the same search found 0 matches.');
