import http from 'node:http';
import https from 'node:https';
import { isAddress, parseJSON } from '../protocol/verify.mjs';
import { bodyLimit, check, decode } from './files.mjs';

const version = '2025-11-25';
const errors = new Set(['INVALID', 'DENIED', 'EXPIRED', 'CONFLICT', 'NOT_FOUND', 'LIMIT', 'UNAVAILABLE']);

function remote(condition) {
  check(condition, 'UNAVAILABLE');
}

function authority(origin) {
  check(URL.canParse(origin));
  const url = new URL(origin);
  check(url.origin === origin && url.port !== '0'
    && (url.protocol === 'https:' || (url.protocol === 'http:'
      && ['127.0.0.1', '[::1]'].includes(url.hostname))));
  return url;
}

function checkRejection(status, data) {
  if (status >= 400 && data?.ok === false && Object.keys(data).length === 2 && errors.has(data.error)) {
    check(false, data.error);
  }
}

// Direct connection only. No redirects, cookies, proxy settings or retries.
async function request(url, path, message, negotiated, deadline) {
  const payload = message && Buffer.from(JSON.stringify(message));
  check(!payload || payload.length <= bodyLimit, 'LIMIT');
  const headers = { accept: 'application/json, text/event-stream', 'cache-control': 'no-store' };
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  if (negotiated) headers['mcp-protocol-version'] = version;
  const client = url.protocol === 'https:' ? https : http;
  const budget = Math.min(5000, Math.floor(deadline - performance.now()));
  remote(budget > 0);
  try {
    const response = await new Promise((resolve, reject) => {
      const req = client.request(url, {
        path, agent: false, headers, method: payload ? 'POST' : 'GET',
        signal: AbortSignal.timeout(budget),
      }, resolve);
      req.on('error', reject);
      req.end(payload);
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      remote(size <= bodyLimit);
      chunks.push(chunk);
    }
    const status = response.statusCode;
    remote(response.complete && !response.headers['content-encoding']);
    if (status === 202 && size === 0) return { status };
    remote(/^application\/json(?:\s*;|$)/i.test(response.headers['content-type']));
    return { status, data: decode(Buffer.concat(chunks, size)) };
  } catch {
    remote(false);
  }
}

async function mcp(url, deadline) {
  let count = 0;
  async function call(method, params) {
    const id = ++count;
    const notification = method === 'notifications/initialized';
    const message = { jsonrpc: '2.0', method, params };
    if (!notification) message.id = id;
    const { status, data } = await request(url, '/mcp', message, method !== 'initialize', deadline);
    checkRejection(status, data);
    if (notification) return remote(status === 202 && data === undefined);
    remote(status === 200 && data?.jsonrpc === '2.0' && data.id === id
      && !Object.hasOwn(data, 'error') && data.result);
    return data.result;
  }

  const init = await call('initialize', {
    protocolVersion: version, clientInfo: { name: 'trade-space-cli', version: '3.5.0' }, capabilities: {},
  });
  remote(init.protocolVersion === version && init.capabilities?.tools);
  await call('notifications/initialized', {});
  const { tools } = await call('tools/list', {});
  remote(Array.isArray(tools) && ['describe', 'trade'].every(name =>
    tools.some(tool => tool?.name === name)));

  return async (name, args) => {
    const result = await call('tools/call', { name, arguments: args });
    const part = result.content?.[0];
    remote(Array.isArray(result.content) && result.content.length === 1 && part?.type === 'text');
    let value;
    try { value = parseJSON(part.text); } catch { remote(false); }
    remote((result.isError ?? false) === (value?.ok === false));
    return value;
  };
}

export async function connect({ origin, transport = 'http', provider }) {
  const url = authority(origin);
  check(transport === 'http' || transport === 'mcp');
  const deadline = performance.now() + 15_000;
  let description;
  let submit;
  if (transport === 'mcp') {
    const tool = await mcp(url, deadline);
    const info = await tool('describe', {});
    remote(typeof info?.guide === 'string' && info.guide.length > 0);
    description = info.provider;
    submit = packet => tool('trade', { packet });
  } else {
    const info = await request(url, '/v1/provider', undefined, false, deadline);
    checkRejection(info.status, info.data);
    remote(info.status === 200);
    description = info.data;
    submit = async packet => {
      const { status, data } = await request(url, '/v1/action', packet, false, deadline);
      remote(status === 200 ? data?.ok === true : status >= 400 && data?.ok === false);
      return data;
    };
  }

  remote(description?.v === 1
    && typeof description.provider === 'string' && /^[0-9a-f]{32}$/.test(description.provider)
    && isAddress(description.reviewer) && typeof description.policy === 'string' && description.policy);
  const count = Object.keys(description).length;
  if (description.rules === 'trade-3.1') remote(count === 5);
  else {
    remote(description.simulation === true && description.ledger !== description.provider
      && typeof description.ledger === 'string' && /^[0-9a-f]{32}$/.test(description.ledger));
    remote((description.rules === 'trade-3.2' && count === 7)
      || (['trade-3.3', 'trade-3.5'].includes(description.rules) && count === 8 && isAddress(description.arbitrator)
        && description.arbitrator !== description.reviewer));
  }
  check(!provider || provider === description.provider, 'CONFLICT');
  async function execute(packet) {
    const response = await submit(packet);
    remote(response && Object.keys(response).length === 2
      && (response.ok === true && response.result && typeof response.result === 'object'
        || response.ok === false && errors.has(response.error)));
    return response;
  }
  return { description, execute };
}
