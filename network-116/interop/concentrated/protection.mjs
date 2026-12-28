// Read-only counts inside one W. No request fields or signing data cross IPC.
import { subscribe } from 'node:diagnostics_channel';

function count(name) {
  if (process.connected) process.send(name);
}
subscribe('http.server.response.finish', ({ request, response }) => {
  if (request.url === '/v7/observe') count(response.statusCode === 200 ? 'accepted' : 'rejected');
  if (request.url === '/v7/check') count('checks');
});
subscribe('http.client.request.start', ({ request }) => {
  if (request.path === '/v7/head') count('heads');
});
subscribe('http.client.response.finish', ({ request, response }) => {
  if (request.path === '/v7/head' && response.statusCode === 429) count('limited');
});
