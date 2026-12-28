// Adapted from group-load/observe.mjs. Loaded only in the index process.
// Count advertised 200 payload bytes, not headers or subscriber acceptance.
import { subscribe } from 'node:diagnostics_channel';

const hosts = new Map();
const groups = JSON.parse(process.env.GROUP_PORTS);
groups.forEach((ports, group) => {
  for (const port of ports) hosts.set('127.0.0.1:' + port, group);
});
const target = '127.0.0.1:' + groups[0][2];
let enabled = false;
let active;

function count(group, event, bytes = 0) {
  if (process.connected) process.send({ group, event, bytes });
}

function disconnect() {
  if (!active || active.destroyed) return;
  // Close the actual transport, letting the normal client handle socket failure.
  active.destroy();
  count(0, 'cut');
}

process.on('message', ({ id, enabled: next }) => {
  if (!Number.isSafeInteger(id) || typeof next !== 'boolean') return;
  enabled = next;
  if (enabled) disconnect();
  if (process.connected) process.send({ ack: id, enabled });
});
// A control listener must not keep a stopped product process alive.
process.channel.unref();

subscribe('http.client.request.start', ({ request }) => {
  const host = request.getHeader('host');
  const group = hosts.get(host);
  if (group === undefined) return;
  if (request.path === '/v9/feed') {
    count(group, 'feed');
    if (host !== target) return;
    const socket = request.socket;
    active = socket;
    request.once('close', () => {
      if (active === socket) active = undefined;
    });
    if (enabled) disconnect();
  } else if (['/v7/check', '/v7/head', '/v7/refresh', '/v1/read'].includes(request.path)) {
    count(group, 'perItem');
  }
});

subscribe('http.client.response.finish', ({ request, response }) => {
  if (request.path !== '/v9/feed' || response.statusCode !== 200) return;
  const group = hosts.get(request.getHeader('host'));
  if (group !== undefined) count(group, 'answered', Number(response.headers['content-length']));
});
