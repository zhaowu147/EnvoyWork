import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { connectPairNode, createPublisher, openHost } from '../../../assistant/index.mjs';
import { pairId } from '../../../core/index.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openRelay } from '../../../test/relay.mjs';

const capacity = { code: 'CAPACITY' };

// The same 243 attempted keys in both cases. Include the actual submitted
// post so an admitted batch independently proves the original is readable.
async function compete(client, key, signature, reserved) {
  const keys = [key, ...Array.from({ length: 4 }, (_, i) => ({ owner: key.owner, id: 'other-' + i }))];
  const full = reserved ? 46 : 48;
  const sizes = [...Array(48).fill(5), 2, 1];
  let charged = 0;
  for (const [i, size] of sizes.entries()) {
    const read = client.readBatch({ keys: keys.slice(0, size) });
    if (i < full || (reserved && size === 2)) {
      const { items } = await read;
      assert.equal(items.length, size);
      assert.ok(items[0].status === 'active' && items[0].record.signature === signature);
      assert.ok(items.slice(1).every(item => item.status === 'missing'));
      charged += size;
    } else {
      await assert.rejects(read, capacity);
    }
  }
  assert.equal(charged, reserved ? 232 : 240);
}

for (const reserved of [false, true]) {
  test(reserved ? 'eight shared reads remain after the same burst' : 'default saturation keeps one receipt pending',
    { timeout: 15_000 }, async t => {
      // As in gateway/test/batch.test.mjs, freeze only monotonic elapsed time.
      // Authorization uses real wall time. Never change the system clock.
      let time = performance.now();
      t.mock.method(performance, 'now', () => time);
      const relay = await openRelay(t);
      const peer = await openRelay(t);
      using temp = mkdtempDisposableSync(join(tmpdir(), 'ew-reserve-'));
      const root = realpathSync(temp.path);
      using resources = new DisposableStack();
      const directory = openDirectory({ path: join(root, 'directory'), pair: pairId(relay.url, peer.url) });
      resources.defer(() => directory.close());
      const host = openHost({ path: join(root, 'host'), create: true });
      resources.defer(() => host.close());
      const server = createGateway({
        directory, origin: relay.url, peer: peer.url, batchRead: true,
        ...(reserved ? { singleReadReserve: 8 } : {}),
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        relay.routeTo('http://127.0.0.1:' + server.address().port);
        const writer = await connectPairNode(relay.url);
        const reader = await connectPairNode(relay.url);
        const firstRead = Promise.withResolvers();
        const resumeRead = Promise.withResolvers();
        const approvals = [];
        let reads = 0;
        let refused = 0;
        // Pause only the first outbound read. Never synthesize a receipt,
        // replace a result or alter the server's checking or admission path.
        const channel = Object.freeze({
          ...writer,
          async read(key) {
            if (++reads === 1) {
              firstRead.resolve(key);
              await resumeRead.promise;
            }
            try {
              return await writer.read(key);
            } catch (error) {
              if (error.code === 'CAPACITY') refused++;
              throw error;
            }
          },
        });
        const publisher = createPublisher({
          channel, host,
          confirm(preview) {
            approvals.push(preview.action);
            return ['publish', 'withdraw'].includes(preview.action);
          },
        });
        const text = randomUUID();
        const writing = publisher.publish({
          text, keywords: [], audience: 'public', contact: false, expiresAt: null,
        });
        const key = await Promise.race([firstRead.promise, writing.then(() => null)]);
        assert.ok(key);
        let result;
        try {
          const { value } = host.get(writer.node, key.id);
          assert.ok(value.status === 'pending' && value.acknowledged === true);
          assert.equal(relay.report().forwarded, 1);
          await compete(reader, key, value.record.signature, reserved);
        } finally {
          resumeRead.resolve();
          result = await writing;
        }

        assert.equal(reads, 1);
        assert.equal(refused, reserved ? 0 : 1);
        assert.equal(result.status, reserved ? 'published' : 'pending');
        assert.ok(result.id === key.id && result.owner === key.owner);
        assert.equal(relay.report().attempts, 1);
        if (!reserved) {
          await assert.rejects(reader.read(key), capacity);
          await assert.rejects(reader.search({ terms: [text] }), capacity);
          // Supply elapsed time only after observing the unresolved receipt.
          time += 1000;
          const reconciled = await publisher.resume(key.id);
          assert.ok(reconciled.status === 'published' && reconciled.id === key.id && reconciled.version === 1);
        }
        assert.equal(relay.report().attempts, 1);
        assert.deepEqual(approvals, ['publish']);
        const page = await reader.search({ terms: [text] });
        assert.ok(page.records.length === 1 && page.records[0].body.id === key.id);
        const withdrawal = await publisher.withdraw(key.id);
        assert.ok(withdrawal.status === 'withdrawn' && withdrawal.version === 2);
        assert.equal(relay.report().attempts, 2);
        assert.equal(relay.report().forwarded, 2);
        assert.deepEqual(approvals, ['publish', 'withdraw']);
        if (reserved) {
          // One publication read + one search + three withdrawal reads.
          assert.equal(reads, 4);
          for (let i = 0; i < 3; i++) assert.equal((await reader.read(key)).status, 'withdrawn');
          await assert.rejects(reader.read(key), capacity);
          await assert.rejects(reader.search({ terms: [text] }), capacity);
        }
      } finally {
        await new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections();
        });
      }
    });
}
