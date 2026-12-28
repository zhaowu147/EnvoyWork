// Independent synthetic signing identities for assistant-only loopback tests.
import { randomBytes } from 'node:crypto';
import { createOwner, toHead } from '../../../core/index.mjs';
import { feedItem } from '../../../core/feed.mjs';
import { createDisplayTree, signDisplay } from '../../../core/display.mjs';

export function authority(pair, node = 'http://127.0.0.1:1') {
  const { owner: key, privateKey } = createOwner();
  const pin = { pair, node, stamp: randomBytes(16).toString('base64url'), key };
  function sign(records, tip = records.length, at = Date.now(), fixed = pin) {
    const tree = createDisplayTree();
    records.forEach((row, i) => tree.set(feedItem(i + 1, 'confirmed', toHead(row))));
    const seal = signDisplay(fixed, privateKey, { tip, root: tree.root(), at });
    return records.map((_, i) => ({ seal, seq: i + 1, siblings: tree.path(i + 1) }));
  }
  return { pin, sign };
}
