import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';

const probe = `
  import http from 'node:http';
  const [[a,,w], [,,other]] = JSON.parse(process.env.GROUP_PORTS);
  function read(port, path) {
    return new Promise(resolve => {
      const req = http.request({host: '127.0.0.1', port, path, method:'POST'}, res => {
        res.resume();
        res.once('end', () => resolve(true));
      });
      req.once('error', cause => resolve(cause.code));
      req.end();
    });
  }
  process.on('message', async ({ enabled }) => {
    const results = await Promise.all([
      read(w, '/v9/feed'), read(other, '/v9/feed'),
      read(w, '/v7/observe'), read(a, '/v9/feed'),
    ]);
    process.send({results});
    if (!enabled) process.disconnect();
  });
  process.channel.ref();
  process.send({ready:true});
`;

test('only selected feed fails promptly and resumes after IPC release', { timeout: 5000 }, async t => {
  const ports = [];
  for (let i = 0; i < 3; i++) {
    const server = createServer((req, res) => res.end('ok'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ports.push(server.address().port);
    t.after(() => server.close());
  }
  const [a, w, other] = ports;
  const observer = join(import.meta.dirname, '..', 'observe.mjs');
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + observer, '--import', observer,
    '--input-type=module', '-e', probe,
  ], {
    env: { GROUP_PORTS: JSON.stringify([[a, a, w], [other, other, other]]) },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  let cuts = 0;
  let ack = 0;
  child.on('message', message => {
    if (message.event === 'cut') cuts++;
    if (message.ack) ack = message.ack;
    if (message.results) child.emit('results', message.results);
  });
  await once(child, 'message');
  for (const id of [1, 2]) {
    const enabled = id === 1;
    child.send({ id, enabled });
    const [results] = await once(child, 'results');
    assert.equal(ack, id);
    assert.deepEqual(results, [enabled ? 'ECONNRESET' : true, true, true, true]);
    assert.equal(cuts, 1);
  }
  assert.deepEqual(await closed, [0, null]);
});
