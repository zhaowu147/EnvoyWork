import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';

const root = join(process.cwd(), 'release');
const protocolVersion = '2025-11-25';
const json = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const known = ['DENIED', 'NOT_FOUND', 'EXPIRED', 'CONFLICT', 'INVALID', 'LIMIT', 'UNAVAILABLE'];
const timeout = 6000;

function args(dir, entry) {
  return ['--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + dir,
    '--allow-fs-write=' + dir, join(root, entry)];
}

export function cli(dir, commands, input = '') {
  const child = spawnSync(process.execPath, [...args(dir, 'cli.mjs'), ...commands], {
    cwd: dir, env: {}, input, encoding: 'utf8', timeout, maxBuffer: 64 * 1024,
  });
  assert.equal(child.status, 0);
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.ok, true);
  return reply;
}

function serverArgs(dir, mode, reviewer, escrowDir, arbitrator, rules) {
  const command = args(dir, 'server.mjs');
  command.push('--dir', dir, '--mode', mode, '--reviewer', reviewer, '--port', '0');
  if (escrowDir) {
    command.unshift('--allow-child-process', '--allow-fs-read=' + escrowDir, '--allow-fs-write=' + escrowDir);
    command.push('--escrow-dir', escrowDir);
  }
  if (arbitrator) command.push('--arbitrator', arbitrator);
  if (rules) command.push('--rules', rules);
  return command;
}

export function refuseOpen(dir, reviewer, expected, escrowDir, arbitrator, rules) {
  const attempt = spawnSync(process.execPath, serverArgs(dir, 'existing', reviewer, escrowDir, arbitrator, rules),
  { cwd: root, env: {}, encoding: 'utf8', timeout, maxBuffer: 4096 });
  assert.equal(attempt.status, 1);
  assert.equal(attempt.stdout, '');
  const line = attempt.stderr.split('\n').find(text => text.startsWith('{'));
  const reply = JSON.parse(line);
  assert.deepEqual(reply, { ok: false, error: reply.error });
  assert.ok([expected].flat().includes(reply.error));
}

export async function service(dir, reviewer, mode, escrowDir, arbitrator, rules) {
  if (mode === 'create') {
    mkdirSync(dir, { mode: 0o700 });
    if (escrowDir) mkdirSync(escrowDir, { mode: 0o700 });
  }
  const child = spawn(process.execPath, serverArgs(dir, mode, reviewer, escrowDir, arbitrator, rules),
  { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const kill = () => child.kill('SIGKILL');
  process.once('exit', kill);
  async function stop(signal = 'SIGTERM') {
    const watchdog = setTimeout(kill, timeout);
    try {
      child.kill(signal);
      const [code, reason] = await closed;
      if (signal === 'SIGKILL') assert.equal(reason, signal);
      else assert.equal(code, 0);
    } finally {
      clearTimeout(watchdog);
      process.off('exit', kill);
    }
  }
  try {
    let output = '';
    const signal = AbortSignal.timeout(timeout);
    while (!output.includes('\n')) {
      const [chunk] = await Promise.race([once(child.stdout, 'data', { signal }), closed]);
      assert.ok(Buffer.isBuffer(chunk));
      output += chunk.toString('utf8');
      assert.ok(output.length <= 512);
    }
    const { origin, provider } = JSON.parse(output);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(provider, /^[a-f0-9]{32}$/);
    return { origin, provider, stop };
  } catch (error) {
    kill();
    await closed;
    process.off('exit', kill);
    throw error;
  }
}

export async function newParty(host, via, identity) {
  const key = identity ?? await host.client.generateIdentity();
  function represent(as) {
    const packet = (action, options = {}, provider = host.provider) =>
      host.client.sign(key, provider, action, { as, ...options });
    return {
      address: key.address, packet, represent,
      async act(action, options) {
        return host.wire.send(await packet(action, options), via);
      },
      async refuse(action, ...codes) {
        return host.wire.send(await packet(action), via, codes.length ? codes : ['DENIED']);
      },
    };
  }
  return represent(key.address);
}

export function connect(site, report) {
  const { origin, provider } = site;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  let counter = 0;
  async function exchange(path, body, headers = {}) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST', body,
      headers: body === undefined ? headers : { ...json, ...headers },
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    assert.equal(response.headers.has('access-control-allow-origin'), false);
    const text = await response.text();
    report.responses++;
    report.responseBytes += Buffer.byteLength(text);
    return { status: response.status, text };
  }
  async function rpc(method, params, notify = false) {
    const id = notify ? undefined : ++counter;
    const headers = method === 'initialize' ? {} : { 'MCP-Protocol-Version': protocolVersion };
    const { status, text } = await exchange('/mcp', JSON.stringify({ jsonrpc: '2.0', id, method, params }), headers);
    assert.equal(status, notify ? 202 : 200);
    if (notify) return assert.equal(text, '');
    const reply = JSON.parse(text);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    assert.ok(reply.result && !reply.error);
    return reply.result;
  }
  async function tool(name, args) {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.equal(reply.content.length, 1);
    assert.equal(reply.content[0].type, 'text');
    const envelope = JSON.parse(reply.content[0].text);
    assert.equal(reply.isError === true, envelope.ok === false);
    return envelope;
  }
  async function discover(reviewer, simulation = false, arbitrator, rules) {
    const init = await rpc('initialize', { protocolVersion, capabilities: {},
      clientInfo: { name: 'local-check', version: '1' } });
    assert.equal(init.protocolVersion, protocolVersion);
    await rpc('notifications/initialized', {}, true);
    const tools = await rpc('tools/list', {});
    assert.deepEqual(tools.tools.map(item => item.name).sort(), ['describe', 'trade']);
    const description = await exchange('/v1/provider');
    assert.equal(description.status, 200);
    const info = JSON.parse(description.text);
    if (simulation) {
      assert.match(info.ledger, /^[a-f0-9]{32}$/);
      const mode = arbitrator ? { rules: rules ?? 'trade-3.3', arbitrator } : { rules: 'trade-3.2' };
      assert.deepEqual(info, { v: 1, provider, ...mode, reviewer,
        policy: info.policy, simulation: true, ledger: info.ledger });
      assert.match(info.policy, /simulat/i);
      assert.match(info.policy, /escrow/i);
      if (arbitrator) {
        assert.match(info.policy, /arbitrator/i);
        if (rules === 'trade-3.5') assert.match(info.policy, /72[ -]hour/i);
        else assert.match(info.policy, /advance/i);
      }
    } else {
      assert.deepEqual(info, { v: 1, provider, rules: 'trade-3.1', reviewer, policy: info.policy });
    }
    assert.match(info.policy, /operator/i);
    assert.match(info.policy, /retai/i);
    const details = await tool('describe', {});
    assert.deepEqual(details.provider, info);
    const extra = arbitrator ? ['/web/dispute.mjs'] : [];
    if (rules === 'trade-3.5') extra.push('/web/current.mjs', '/web/decision.mjs', '/web/receipts.mjs');
    for (const path of ['/', '/index.html', '/web/app.mjs', '/web/deal.mjs', '/web/site.css', ...extra,
      '/protocol/client.mjs', '/SKILL.md']) {
      const result = await exchange(path);
      assert.equal(result.status, 200);
      const name = path === '/' || path === '/index.html' ? 'web/index.html' : path.slice(1);
      const asset = readFileSync(join(root, name), 'utf8');
      if (path === '/SKILL.md') {
        const sections = asset.trim().split(/^<!-- /m);
        assert.equal(sections.shift(), '');
        const labels = sections.map(section => section.split(' -->\n', 1)[0]);
        assert.deepEqual(labels.toSorted(), ['trade-3.1', 'trade-3.2', 'trade-3.3', 'trade-3.5']);
        const selected = sections[labels.indexOf(info.rules)].split(' -->\n')[1];
        assert.equal(result.text, selected.trim() + '\n');
        assert.ok(result.text.includes(info.rules));
        assert.equal(details.guide, result.text);
      } else assert.equal(result.text, asset);
    }
    for (const path of ['/escrow/index.mjs', '/store/index.mjs', '/protocol/verify.mjs', '/trade.sqlite',
      '/SHA256SUMS', '/store/dispute.mjs', '/client/dispute.mjs', '/client/receipts.mjs',
      '/store/decision.mjs', '/store/current.mjs', '/client/decision.mjs']) {
      assert.equal((await exchange(path)).status, 404);
    }
    return info;
  }
  async function send(packet, via, expected = []) {
    let reply;
    assert.ok(!Object.hasOwn(packet, 'privateKey'));
    if (via === 'mcp') {
      report.mcp++;
      reply = await tool('trade', { packet });
    } else {
      assert.equal(via, 'http');
      report.http++;
      const { status, text } = await exchange('/v1/action', JSON.stringify(packet));
      reply = JSON.parse(text);
      if (reply.ok) assert.equal(status, 200);
      else assert.ok(status >= 400 && status < 600);
    }
    if (known.includes(reply.error)) report.lastError = reply.error;
    if (expected.length) {
      assert.deepEqual(reply, { ok: false, error: reply.error });
      assert.ok(expected.includes(reply.error));
      report.refusals++;
      if (reply.error === 'EXPIRED') report.expired++;
    } else {
      assert.equal(reply.ok, true);
      assert.ok(reply.result && typeof reply.result === 'object');
    }
    delete report.lastError;
    return reply.result;
  }
  return { exchange, discover, send };
}

// A one-use loopback relay accepts one locally signed write. The origin sends
// headers, but the application socket closes before receiving any reply.
export async function loseReply(origin, packet) {
  let cut = false;
  const relay = createServer((incoming, outgoing) => {
    const upstream = request(origin + '/v1/action', { method: 'POST', headers: json, agent: false,
      signal: AbortSignal.timeout(timeout) }, response => {
      cut = true;
      response.destroy();
      outgoing.destroy();
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  try {
    const target = 'http://127.0.0.1:' + relay.address().port;
    await assert.rejects(fetch(target, { method: 'POST', body: JSON.stringify(packet),
      redirect: 'error', signal: AbortSignal.timeout(timeout) }), TypeError);
    assert.equal(cut, true);
  } finally {
    relay.closeAllConnections();
    await new Promise(resolve => relay.close(resolve));
  }
}

// Each interim response tells us the gateway received the headers. Only the
// first socket carries a partial upload. The overflow probe is a small read.
export async function pressure(origin, packet, readPacket, report) {
  const held = [];
  const read = Buffer.from(JSON.stringify(readPacket));
  const upload = Buffer.from(JSON.stringify(packet));
  function open(size, wait = false) {
    const headers = { ...json, 'Content-Length': size };
    if (wait) headers.Expect = '100-continue';
    const req = request(origin + '/v1/action', {
      method: 'POST', agent: false, headers, signal: AbortSignal.timeout(timeout),
    });
    const response = once(req, 'response').then(async ([res]) => {
      let text = '';
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, body: JSON.parse(text) };
    });
    // The interrupted upload must have no response. Observe errors even
    // on sockets whose results are checked later in the sequence.
    response.catch(() => {});
    req.on('error', () => {});
    const item = { req, response };
    held.push(item);
    return item;
  }

  try {
    report.phase = 'request_size_limit';
    const large = open(2 * 1024 * 1024 + 1);
    large.req.flushHeaders();
    const refusal = { ok: false, error: 'LIMIT' };
    assert.deepEqual(await large.response, { status: 413, body: refusal });
    report.refusals++;
    large.req.destroy();

    report.phase = 'hold_upload';
    const partial = open(upload.length, true);
    await once(partial.req, 'continue');
    await new Promise((resolve, reject) => {
      partial.req.write(upload.subarray(0, -1), error => error ? reject(error) : resolve());
    });
    report.phase = 'hold_reads';
    const reads = [];
    for (let i = 0; i < 15; i++) {
      const entry = open(read.length, true);
      await once(entry.req, 'continue');
      reads.push(entry);
    }

    report.phase = 'overflow_429';
    const overflow = open(read.length);
    overflow.req.end(read);
    assert.deepEqual(await overflow.response, { status: 429, body: refusal });
    report.refusals++;
    report.overflows++;

    report.phase = 'interrupt_upload';
    partial.req.destroy();
    await assert.rejects(partial.response, { code: 'ECONNRESET' });
    report.phase = 'release_reads';
    // Client-side abort alone does not establish that the server has released
    // its slots. Complete the other real reads before checking the receipt.
    for (const entry of reads) entry.req.end(read);
    for (const { response } of reads) {
      const { status, body } = await response;
      assert.equal(status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.result.space, packet.action.space);
      report.released++;
    }
  } finally {
    for (const item of held) item.req.destroy();
    await Promise.allSettled(held.map(item => item.response));
  }
}
