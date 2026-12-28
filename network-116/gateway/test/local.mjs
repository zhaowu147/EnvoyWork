import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { createGateway } from '../index.mjs';

export const jsonHeaders = { 'Content-Type': 'application/json' };
export const mcpHeaders = {
  ...jsonHeaders,
  Accept: 'application/json, text/event-stream',
  'MCP-Protocol-Version': '2025-11-25',
};

export const unused = {
  search() { throw new Error('unexpected search'); },
  read() { throw new Error('unexpected read'); },
  submit() { throw new Error('unexpected submission'); },
};

// Wait for a complete request to reach the handler before stepping a mocked timer.
export async function received(server) {
  const [req, res] = await once(server, 'request');
  if (!req.readableEnded) await once(req, 'end');
  await setImmediate();
  return res;
}

export async function local(t, methods = {}, config = {}) {
  const server = createGateway({ ...config, directory: { ...unused, ...methods } });
  assert.equal(server.listening, false);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const node = 'http://127.0.0.1:' + port;

  function send(path, { method = 'GET', headers, body, chunks, timeout = 5000 } = {}) {
    return new Promise((resolve, reject) => {
      const options = { path, method, headers, host: '127.0.0.1', port, timeout, agent: false };
      const req = request(options, res => {
        const parts = [];
        res.on('error', reject);
        res.on('data', part => parts.push(part));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          });
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      for (const chunk of chunks ?? []) req.write(chunk);
      req.end(body);
    });
  }

  function post(path, data, headers = {}) {
    const base = path === '/mcp' ? mcpHeaders : jsonHeaders;
    return send(path, {
      method: 'POST', headers: { ...base, ...headers }, body: JSON.stringify(data),
    });
  }

  function rpc(method, params, headers = {}) {
    return post('/mcp', { jsonrpc: '2.0', id: 0, method, params }, headers);
  }

  async function call(name, args) {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.equal(reply.status, 200);
    const { id, result } = reply.json();
    assert.equal(id, 0);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result;
  }

  return { node, server, port, send, post, rpc, call };
}
