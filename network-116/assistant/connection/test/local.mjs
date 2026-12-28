import { once } from 'node:events';
import { createServer } from 'node:http';
import { createOwner, signPost } from '../../../core/index.mjs';

export function sample() {
  const { owner, privateKey } = createOwner();
  const key = { owner, id: 'inn' };
  function publish(version, text = '在京都经营过民宿，中日双语', expiresAt = null) {
    return signPost({
      action: 'publish', ...key, version, text, keywords: ['民泊運営'],
      audience: 'public', expiresAt, contact: false,
    }, privateKey);
  }
  function withdraw(version) {
    return signPost({ action: 'withdraw', ...key, version }, privateKey);
  }
  return { key, publish, withdraw };
}

export async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

export function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Set-Cookie': 'synthetic=ignored' });
  res.end(JSON.stringify(value));
}

export async function fixture(t, handle) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const data = text ? JSON.parse(text) : undefined;
    calls.push({ path: req.url, method: req.method, headers: req.headers, data });
    handle(req.url, res, info, data);
  });
  const node = await listen(t, server);
  const endpoints = {
    home: node + '/', skill: node + '/agent/v1/SKILL.md', manifest: node + '/.well-known/envoywork.json',
    mcp: node + '/mcp', search: node + '/v1/search', read: node + '/v1/read', submit: node + '/v1/submit',
  };
  const info = {
    node, endpoints, version: '116', phase: 1, network: 'EnvoyWork', scope: 'local',
    capabilities: ['search', 'read', 'submit', 'describe'], alternatives: [],
    expiresAt: Date.now() + 300_000, mcpVersions: ['2025-11-25', '2025-06-18', '2025-03-26'],
  };
  return { node, endpoints, calls, info };
}

export function guide(info) {
  return 'EnvoyWork 116\nenvoywork.discovery.116.post\n' + Object.values(info.endpoints).join('\n');
}
