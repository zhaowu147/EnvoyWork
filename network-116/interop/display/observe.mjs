// Read-only counters in the isolated index process. No payloads or URLs
// leave this observer. No request or response object is modified.
import { subscribe } from 'node:diagnostics_channel';

subscribe('http.client.request.start', ({ request }) => {
  if (request.path === '/v9/feed') process.send('feed');
  if (request.path === '/v7/check' || request.path === '/v1/read') process.send('perItem');
});
subscribe('http.client.response.finish', ({ request, response }) => {
  if (request.path === '/v9/feed' && response.statusCode === 200) process.send('answered');
});
