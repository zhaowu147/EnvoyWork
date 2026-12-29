// A separate file and signature domain for author-controlled public posts.
import { portableHead, verifyPortable, verifyPortableItem } from '../core/portable.mjs';
import { attachCatalog, catalogOptions } from './index.mjs';
import { decodeIndex, nodeIndex } from './mesh.mjs';
import { openStore, protect } from './storage.mjs';

const portable = Object.freeze({
  verify: verifyPortable,
  head: portableHead,
  verifyItem: verifyPortableItem,
});

export function openPortableIndex(options) {
  return protect(() => {
    const settings = catalogOptions(options, true);
    const store = openStore(options.path, { index: 'portable', existing: settings.existing });
    const catalog = attachCatalog(store, {
      ...settings, portable, decodeIndex: (item, now) => decodeIndex(item, now, portable.verifyItem),
    });
    return nodeIndex(store, catalog);
  });
}
