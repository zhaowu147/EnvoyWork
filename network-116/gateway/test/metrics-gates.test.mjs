import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { request } from 'node:http';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createOwner } from '../../core/index.mjs';
import { hashMail, mailId } from '../../core/mail.mjs';
import { createActions } from '../actions.mjs';
import { createMail } from '../mail.mjs';
import { limitOf } from '../wire.mjs';
import { jsonHeaders, local, unused } from './local.mjs';

async function measured(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (line, done) => {
    lines.push(line);
    done();
    return true;
  });
  const { server, port, send, post } = await local(t, {
    read: () => ({ status: 'missing', record: null }),
  }, { metrics: true });
  const key = { owner: createOwner().owner, id: 'synthetic' };

  async function summary() {
    const closed = once(server, 'close');
    server.close();
    await closed;
    assert.equal(lines.length, 1);
    const totals = JSON.parse(lines[0]);
    assert.equal(totals.requests, totals.ok + 1);
    assert.equal(totals.rejected, 1);
    assert.equal(totals.capacity, 1);
    return totals;
  }
  return { port, send, body: JSON.stringify(key), read: () => post('/v1/read', key), summary };
}

test('entry rejection consumes no read work and the next window admits a read', async t => {
  let now = 1;
  t.mock.method(performance, 'now', () => now);
  const { send, read, summary } = await measured(t);
  for (let i = 0; i < 480; i++) {
    assert.equal((await send('/')).status, 200);
  }
  assert.equal((await read()).status, 429);
  now += 1000;
  assert.equal((await read()).status, 200);
  const totals = await summary();
  assert.equal(totals.requests, 482);
  assert.equal(totals.readKeys, 1);
  assert.equal(totals.peakInFlight, 1);
  assert.deepEqual(totals.capacityByReason, { entry: 1 });
});

test('mail distinguishes eight occupied status slots from a storage refusal', () => {
  const mail = createMail({
    key: createOwner().owner,
    handle() { throw Object.assign(new Error(), { code: 'CAPACITY' }); },
  });
  const run = createActions(unused, undefined, undefined, mail);
  const status = { action: 'status', box: createOwner().owner, mid: mailId(), digest: hashMail({}) };
  function hold(reason) {
    const res = new EventEmitter();
    res.req = { socket: { remoteAddress: '127.0.0.1' } };
    assert.throws(() => run('mail', status, undefined, res),
      error => error.code === 'CAPACITY' && limitOf(error) === reason);
    return res;
  }
  const pending = Array.from({ length: 8 }, () => hold('backend'));
  hold('mailInFlight');
  pending.pop().emit('close');
  pending.push(hold('backend'));
  for (const res of pending) res.emit('close');
});

test('the 65th request cannot raise the peak and one released slot restores service',
  { timeout: 10000 }, async t => {
    const { port, body, read, summary } = await measured(t);
    const pending = [];

    try {
      // A 100 response signals admission. Hold each body until all slots are occupied.
      for (let i = 0; i < 64; i++) {
        const req = request({
          host: '127.0.0.1', port, agent: false, method: 'POST', path: '/v1/read',
          headers: { ...jsonHeaders, Expect: '100-continue', 'Content-Length': Buffer.byteLength(body) },
        });
        pending.push(req);
        req.on('error', () => {});
        req.flushHeaders();
        await once(req, 'continue');
      }
      assert.equal((await read()).status, 429);
      async function finish(req) {
        const response = once(req, 'response');
        req.end(body);
        const [res] = await response;
        res.resume();
        await once(res, 'end');
        assert.equal(res.statusCode, 200);
      }
      await finish(pending[0]);
      assert.equal((await read()).status, 200);
      await Promise.all(pending.slice(1).map(finish));
    } finally {
      for (const req of pending) req.destroy();
    }
    const totals = await summary();
    assert.equal(totals.requests, 66);
    assert.equal(totals.readKeys, 65);
    assert.equal(totals.peakInFlight, 64);
    assert.deepEqual(totals.capacityByReason, { inFlight: 1 });
  });
