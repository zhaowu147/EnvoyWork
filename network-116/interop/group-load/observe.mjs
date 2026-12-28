// Index only. Match fixed loopback ports without inspecting request bodies.
// W sends uncompressed Content-Length. Count advertised 200 payload bytes,
// not connection overhead or evidence that the subscriber accepted a page.
import { subscribe } from 'node:diagnostics_channel';

const hosts = new Map();
JSON.parse(process.env.GROUP_PORTS).forEach((ports, group) => {
  for (const port of ports) hosts.set('127.0.0.1:' + port, group);
});

function count(request, event, bytes = 0) {
  const group = hosts.get(request.getHeader('host'));
  if (group !== undefined && process.connected) process.send({ group, event, bytes });
}

subscribe('http.client.request.start', ({ request }) => {
  if (request.path === '/v9/feed') count(request, 'feed');
  if (['/v7/check', '/v7/head', '/v7/refresh', '/v1/read'].includes(request.path)) {
    count(request, 'perItem');
  }
});
subscribe('http.client.response.finish', ({ request, response }) => {
  if (request.path === '/v9/feed' && response.statusCode === 200) {
    count(request, 'answered', Number(response.headers['content-length']));
  }
});
