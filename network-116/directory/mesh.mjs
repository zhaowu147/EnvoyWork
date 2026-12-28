// A multi-group cache, never an authority for direct reads or submissions.
import { signCard, verifyMeshItem } from '../core/mesh.mjs';
import { field, origin, requireObject } from '../core/wire.mjs';
import { attachCatalog, catalogOptions } from './index.mjs';
import { parseCheckpoint, verifiedChange } from './replication.mjs';
import { input } from './search.mjs';
import { ensure, openStore, protect, refuse } from './storage.mjs';

const maxPositions = 128;

function decodeMesh(item, now) {
  try {
    // Plain data only, including the discriminator used to select the lane.
    requireObject(item);
    let lane = 'state';
    if (Object.hasOwn(item, 'record')) {
      const record = field(item, 'record');
      requireObject(record);
      const body = field(record, 'body');
      requireObject(body);
      if (field(body, 'action') === 'withdraw') lane = 'withdraw';
    }
    return verifiedChange(verifyMeshItem(item, lane, now));
  } catch {
    refuse('INVALID_RECORD');
  }
}

function position(sql, node, lane) {
  const saved = sql('SELECT epoch,after FROM sources WHERE node=? AND lane=?').get(node, lane);
  if (!saved) return { epoch: null, after: 0 };
  const { epoch, after } = saved;
  ensure(epoch === null ? after === 0 : /^[A-Za-z0-9_-]{16,128}$/.test(epoch));
  ensure(Number.isSafeInteger(after) && after >= 0);
  return { epoch, after };
}

function positions(store) {
  function progress(node, lane) {
    return protect(() => {
      input(origin(node) && (lane === 'withdraw' || lane === 'state'));
      return store.transaction(false, sql => position(sql, node, lane));
    });
  }

  function checkpoint(node, request) {
    return protect(() => {
      input(origin(node));
      const { lane, epoch, after } = parseCheckpoint(request);
      store.transaction(true, sql => {
        const saved = position(sql, node, lane);
        if (saved.epoch === epoch && saved.after === after) return;
        if (epoch === null) {
          sql('DELETE FROM sources WHERE node=? AND lane=?').run(node, lane);
          return;
        }
        if (saved.epoch === null) {
          if (sql('SELECT count(*) AS n FROM sources').get().n >= maxPositions) refuse('CAPACITY');
          sql('INSERT INTO sources VALUES(?,?,?,?)').run(node, lane, epoch, after);
        } else {
          sql('UPDATE sources SET epoch=?,after=? WHERE node=? AND lane=?').run(epoch, after, node, lane);
        }
      });
    });
  }
  return { progress, checkpoint };
}

export function openMeshIndex(options) {
  return protect(() => {
    const settings = catalogOptions(options, true);
    const store = openStore(options.path, undefined, true, settings.existing);
    const catalog = attachCatalog(store, undefined, settings, decodeMesh);
    function sign(body) {
      return protect(() => store.transaction(false, (_sql, _catalog, privateKey) => {
        try {
          return signCard(body, privateKey);
        } catch {
          refuse('INVALID_RECORD');
        }
      }));
    }
    return Object.freeze({ key: store.nodeKey, signCard: sign, ...catalog, ...positions(store) });
  });
}
