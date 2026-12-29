// The child reports only the kind of outbound request. No headers, addresses
// or contents leave the process. This follows interop/groups/observe.mjs.
import { subscribe } from 'node:diagnostics_channel';

const neighbors = new Set();
for (const [i, arg] of process.argv.entries()) {
  if (arg === '--portable-neighbor') neighbors.add(new URL(process.argv[i + 1]).host);
}

subscribe('http.client.request.start', ({ request }) => {
  let kind = 'unexpected';
  if (neighbors.has(request.getHeader('host'))) {
    if (request.method === 'GET' && request.path === '/v11/info') kind = 'cards';
    if (request.method === 'POST' && request.path === '/v11/changes') {
      kind = request.getHeader('prefer') === 'wait=30' ? 'waits' : 'pages';
    }
  }
  process.send(kind);
});
