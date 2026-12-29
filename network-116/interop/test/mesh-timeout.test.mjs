import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, createServer, request } from 'node:http';
import { test } from 'node:test';
import { MESH_WAIT_MS, MESH_WAIT_PREFERENCE } from '../../core/mesh.mjs';
import { forwardTimeout, socketTimeoutMs } from '../mesh-timeout.mjs';

test('only an exact mesh wait extends the relay, without lending time to the next reply', async t => {
  const observations = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const socket = res.socket;
    // Observe the restored limit before Node detaches the finished response.
    const result = [];
    res.prependOnceListener('finish', () => result.push(socket.timeout));
    result.push(forwardTimeout(req, res, Buffer.concat(chunks)), socket.timeout);
    observations.push(result);
    res.end();
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => { agent.destroy(); server.close(); });
  server.setTimeout(socketTimeoutMs);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const input = { lane: 'withdraw', after: 0, limit: 32, wait: { epoch: 'a'.repeat(22), state: 0 } };
  const exact = { Prefer: MESH_WAIT_PREFERENCE };
  const cases = [
    { headers: exact }, {}, { headers: { Prefer: ['wait=30', 'wait=30'] } },
    { headers: { Prefer: 'wait=30, return=minimal' } }, { headers: { Prefer: 'wait=31' } },
    { headers: exact, method: 'PUT' }, { headers: exact, path: '/v3/changes' },
    { headers: exact, path: '/v6/changes?wait=30' }, { headers: exact, path: '/v6/search' },
    { headers: exact, body: { ...input, lane: 'state' } }, { headers: exact, body: { ...input, wait: null } },
    { headers: exact, body: { ...input, wait: { ...input.wait, state: -1 } } },
  ];
  for (const { headers, method = 'POST', path = '/v6/changes', body = input } of cases) {
    const req = request({ host: '127.0.0.1', port: server.address().port, agent, headers, method, path });
    const received = once(req, 'response');
    req.end(JSON.stringify(body));
    const [res] = await received;
    res.resume();
    await once(res, 'end');
  }
  assert.equal(observations.length, cases.length);
  assert.deepEqual(observations[0], [MESH_WAIT_MS + 2_000, MESH_WAIT_MS + 3_000, 10_000]);
  for (const row of observations.slice(1)) assert.deepEqual(row, [9_000, 10_000, 10_000]);
});
