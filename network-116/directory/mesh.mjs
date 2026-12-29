// A multi-group cache, never an authority for direct reads or submissions.
import { signCard, verifyMeshItem } from '../core/mesh.mjs';
import { field, origin, requireObject } from '../core/wire.mjs';
import { attachCatalog, catalogOptions } from './index.mjs';
import { mergeTurn, parseCheckpoint, verifiedChange } from './replication.mjs';
import { input } from './search.mjs';
import { ensure, openStore, protect, refuse } from './storage.mjs';

const maxPositions = 128;

export function decodeIndex(item, now, verifyItem = verifyMeshItem) {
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
    return verifiedChange(verifyItem(item, lane, now));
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

function positions(store, applyReplica) {
  function progress(node, lane) {
    return protect(() => {
      input(origin(node) && (lane === 'withdraw' || lane === 'state'));
      return store.transaction(false, sql => position(sql, node, lane));
    });
  }

  function save(sql, node, { lane, epoch, after }) {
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
  }

  function checkpoint(node, request) {
    return protect(() => {
      input(origin(node));
      const value = parseCheckpoint(request);
      store.transaction(true, sql => save(sql, node, value));
    });
  }

  function mergeBatch(node, items, lane, request) {
    return protect(() => {
      input(origin(node));
      mergeTurn(store, applyReplica, items, lane, request, (sql, value) => save(sql, node, value));
    });
  }

  return { progress, checkpoint, mergeBatch };
}

// Both index formats have their own signing identity and per-source positions.
export function nodeIndex(store, { applyReplica, ...catalog }) {
  function sign(body) {
    return protect(() => store.transaction(false, (_sql, _catalog, privateKey) => {
      try {
        const card = signCard(body, privateKey);
        if (store.index === 'portable') {
          ensure(card.body.peer === null && card.body.mailKey === null && card.body.epoch === catalog.peopleEpoch);
        }
        return card;
      } catch {
        refuse('INVALID_RECORD');
      }
    }));
  }
  return Object.freeze({ key: store.nodeKey, signCard: sign, ...catalog, ...positions(store, applyReplica) });
}

export function openMeshIndex(options) {
  return protect(() => {
    const settings = catalogOptions(options, true);
    const store = openStore(options.path, { index: 'mesh', existing: settings.existing });
    return nodeIndex(store, attachCatalog(store, { ...settings, decodeIndex }));
  });
}
