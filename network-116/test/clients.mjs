import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';

const actions = ['search', 'read', 'submit'];
const failures = {
  INVALID_INPUT: 400, INVALID_RECORD: 400, CONFLICT: 409, UNAVAILABLE: 503,
};

// Only ever contact the ephemeral listener under test. No redirects or proxies.
export async function exchange(url, path, { input, headers, status = 200, markdown } = {}) {
  const target = new URL(path, url);
  assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
  assert.equal(target.origin, url);
  assert.ok(!target.username && !target.password);
  const body = JSON.stringify(input);
  const req = request(target, {
    method: body ? 'POST' : 'GET',
    agent: false,
    signal: AbortSignal.timeout(5_000),
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
  });
  req.end(body);
  const [response] = await once(req, 'response');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response) {
    bytes += chunk.length;
    assert.ok(bytes <= 1024 * 1024);
    chunks.push(chunk);
  }
  assert.equal(response.statusCode, status);
  assert.equal(response.headers['cache-control'], 'no-store');
  if (status === 202) return assert.equal(bytes, 0);
  const text = Buffer.concat(chunks).toString('utf8');
  if (markdown) return text;
  assert.match(response.headers['content-type'], /^application\/json\b/);
  return JSON.parse(text);
}

function check(data, error) {
  if (error) assert.deepEqual(data, { error });
  else assert.equal(data.scope, 'local');
  return data;
}

function httpClient(url, endpoints) {
  for (const name of actions) assert.equal(endpoints[name], url + '/v1/' + name);
  return async (name, input, error) => {
    const status = error ? failures[error] : 200;
    assert.ok(status);
    return check(await exchange(url, endpoints[name], { input, status }), error);
  };
}

function checkManifest(url, data) {
  assert.equal(data.scope, 'local');
  assert.equal(data.node, url);
  assert.equal(data.version, '116');
  assert.equal(data.phase, 1);
  assert.ok(data.expiresAt > Date.now());
  assert.deepEqual(data.alternatives, []);
  assert.equal(data.endpoints.skill, url + '/agent/v1/SKILL.md');
  assert.equal(data.endpoints.mcp, url + '/mcp');
  assert.deepEqual(data.capabilities.toSorted(), [...actions, 'describe'].sort());
}

export async function fromHome(url) {
  const home = await exchange(url, '/');
  checkManifest(url, home);
  assert.equal(home.endpoints.manifest, url + '/.well-known/envoywork.json');
  const info = await exchange(url, home.endpoints.manifest);
  checkManifest(url, info);
  assert.deepEqual(home.endpoints, info.endpoints);
  return httpClient(url, home.endpoints);
}

export async function fromGuide(url) {
  const guide = await exchange(url, '/agent/v1/SKILL.md', { markdown: true });
  assert.ok(guide.includes('envoywork.discovery.116.post'));
  const endpoints = {};
  for (const link of guide.match(/http:\/\/127\.0\.0\.1:\d+\/v1\/[a-z]+/g) ?? []) {
    endpoints[new URL(link).pathname.split('/').at(-1)] = link;
  }
  return httpClient(url, endpoints);
}

export async function fromMcp(url) {
  const headers = { Accept: 'application/json, text/event-stream' };
  let id = 0;
  async function rpc(method, params) {
    const input = { jsonrpc: '2.0', id: ++id, method, params };
    const response = await exchange(url, '/mcp', { input, headers });
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, input.id);
    assert.ok(response.result && !response.error);
    return response.result;
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'isolated-acceptance', version: '1' },
  });
  assert.equal(init.protocolVersion, '2025-11-25');
  headers['MCP-Protocol-Version'] = init.protocolVersion;
  await exchange(url, '/mcp', {
    input: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers, status: 202,
  });
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...actions, 'describe'].sort());
  const submit = tools.find(tool => tool.name === 'submit');
  assert.deepEqual(submit.inputSchema.required.toSorted(), ['body', 'signature']);
  async function call(name, input, error) {
    const result = await rpc('tools/call', { name, arguments: input });
    assert.equal(result.isError, Boolean(error));
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return check(result.structuredContent, error);
  }
  const description = await call('describe', {});
  checkManifest(url, description);
  assert.ok(description.guide.includes('envoywork.discovery.116.post'));
  return call;
}
