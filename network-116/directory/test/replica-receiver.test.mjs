// Small end-to-end checks of the real receivers and a new rollback-journal file.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pairId } from '../../core/index.mjs';
import { startMesh } from '../../mesh/index.mjs';
import { startSync } from '../../sync/index.mjs';
import { openDirectory } from '../index.mjs';
import { openMeshIndex } from '../mesh.mjs';
import { author } from './helpers.mjs';

const origin = 'http://127.0.0.1:1';
const epoch = 'synthetic_epoch_116';
const state = { lane: 'state', after: 0, limit: 32 };

async function until(ready) {
  const end = performance.now() + 3000;
  while (!ready()) {
    assert.ok(performance.now() < end, 'receiver did not finish');
    await sleep(5);
  }
}

for (const mesh of [false, true]) {
  const label = mesh ? 'local mesh input' : 'paired HTTP input';
  test(label + ' stops between turns and recovers a rejected page behind a withdrawal', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ew116-replica-'));
    const path = join(root, 'target.sqlite');
    const input = { withdraw: [], state: [] };
    let db, worker, server;
    t.after(async () => {
      await worker?.stop();
      db?.close();
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      rmSync(root, { recursive: true, force: true });
    });
    function changes({ lane, after }) {
      const items = input[lane].slice(after);
      return { lane, epoch, next: after + items.length, items, more: false };
    }
    let peer = 'http://127.0.0.1:2';
    if (!mesh) {
      server = createServer(async (req, res) => {
        let text = '';
        for await (const body of req) text += body;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(changes(JSON.parse(text))));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      peer = 'http://127.0.0.1:' + server.address().port;
    }
    const pair = pairId(origin, peer);
    const person = author('0', pair);
    for (let i = 0; i < 9; i++) {
      input.state.push({ record: person.post('synthetic', 7, { id: String(i) }) });
    }

    const turns = [];
    function start(interrupt = false) {
      db?.close();
      db = mesh ? openMeshIndex({ path }) : openDirectory({ path, pair });
      const receiver = { ...db, mergeBatch(...args) {
        const [items, lane, end] = args.slice(mesh ? 1 : 0);
        db.mergeBatch(...args);
        turns.push([items.length, lane, end?.after]);
        if (interrupt) setImmediate(() => worker.stop());
      } };
      worker = mesh
        ? startMesh({ origin, peer, directory: { changes }, index: receiver })
        : startSync({ origin, peer, directory: receiver });
    }
    const stats = () => mesh ? worker.stats() : worker.status();
    const progress = lane => mesh ? db.progress(origin, lane) : db.progress(lane);
    start(true);
    await until(() => stats().state === 'stopped');
    assert.deepEqual(turns, [[4, 'state', undefined]]);
    assert.equal(db.usage().active, 4);
    assert.equal(progress('state').after, 0);
    assert.equal(stats().items, 0);

    const original = input.state[5];
    const forged = structuredClone(original);
    forged.record.body.text = 'modified without a new signature';
    input.state[5] = forged;
    start();
    await until(() => stats().failures > 0);
    await worker.stop();
    assert.equal(stats().items, 0);
    assert.equal(db.usage().active, 5);
    assert.equal(progress('state').after, 0);

    input.state[5] = original;
    input.withdraw.push({ record: person.withdraw(2) });
    turns.length = 0;
    start();
    await until(() => stats().items === 10);
    await worker.stop();
    assert.deepEqual(turns, [[1, 'withdraw', 1], [4, 'state', undefined],
      [4, 'state', undefined], [1, 'state', 9]]);
    assert.deepEqual(progress('state'), { epoch, after: 9 });
    assert.deepEqual(progress('withdraw'), { epoch, after: 1 });
    assert.equal(db.usage().active, 8);
    assert.equal(db.usage().retained, 9);
    assert.equal(db.changes(state).next, 9);
    assert.equal(db.changes({ ...state, lane: 'withdraw' }).next, 1);
    assert.ok(db.search({ terms: ['synthetic'] }).records.every(r => r.body.id !== '0'));
  });
}
