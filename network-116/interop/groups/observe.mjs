// Passive, index-only Node diagnostics. Identify subscriptions by their
// configured origin, even if the CLI arguments change order on reopen.
import { subscribe } from 'node:diagnostics_channel';

const feeds = new Map();
for (const [i, arg] of process.argv.entries()) {
  if (arg !== '--display-group') continue;
  const file = process.argv[i + 2];
  const node = process.argv[i + 3];
  if (file === 'first.db' || file === 'second.db') {
    feeds.set(new URL(node).host, file === 'first.db' ? 0 : 1);
  }
}

function count(request, name) {
  if (request.path !== '/v9/feed') return;
  const group = feeds.get(request.getHeader('host'));
  process.send(group === undefined ? 'unexpected' : { group, name });
}

subscribe('http.client.request.start', ({ request }) => {
  count(request, 'attempts');
  if (request.path === '/v7/check' || request.path === '/v1/read') process.send('unexpected');
});
subscribe('http.client.response.finish', ({ request, response }) => {
  if (response.statusCode === 200) count(request, 'answered');
});
