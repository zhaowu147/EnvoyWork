import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exchange, fromGuide, fromHome, fromMcp } from './clients.mjs';
import { isolatedRuntime } from './runtime.mjs';

function author(core) {
  const { owner, privateKey } = core.createOwner();
  const key = { owner, id: 'inn' };
  function publish(version, text, options) {
    return core.signPost({
      ...key, action: 'publish', version, text,
      keywords: ['民泊運営'], audience: 'public', expiresAt: null, contact: false,
      ...options,
    }, privateKey);
  }
  function withdraw(version) {
    return core.signPost({ ...key, action: 'withdraw', version }, privateKey);
  }
  // A real signature on a disallowed body must still be refused by the server.
  // The normal client rightly refuses to produce these negative examples.
  function outsideContract(body) {
    const sorted = Object.fromEntries(Object.keys(body).sort().map(k => [k, body[k]]));
    const bytes = Buffer.from('envoywork.discovery.116.post\n' + JSON.stringify(sorted));
    return { body, signature: sign(null, bytes, privateKey).toString('base64url') };
  }
  return { key, publish, withdraw, outsideContract };
}

async function submit(call, record) {
  const { action, owner, id, version } = record.body;
  const status = action === 'publish' ? 'stored' : 'withdrawn';
  assert.deepEqual(await call('submit', record), { status, owner, id, version, scope: 'local' });
}

function verify(core, actual, expected) {
  assert.deepEqual(core.verifyPost(actual), expected.body);
  assert.deepEqual(actual, expected);
}

async function read(core, call, key, status, record = null) {
  const data = await call('read', key);
  assert.deepEqual(data, { status, record, scope: 'local' });
  if (record) verify(core, data.record, record);
}

async function search(core, call, terms, record) {
  const data = await call('search', { terms, limit: 2 });
  assert.deepEqual(data, { records: record ? [record] : [], cursor: null, scope: 'local' });
  if (record) verify(core, data.records[0], record);
}

async function singleEntry(t, kit, name, connect) {
  const { core, state, start } = kit;
  const path = join(state, name + '.sqlite');
  const instance = await start(t, path);
  const call = await connect(instance.url);
  await search(core, call, ['京都', '民宿']);
  await call('search', { terms: [] }, 'INVALID_INPUT');

  const { key, publish, withdraw } = author(core);
  await read(core, call, key, 'missing');
  const first = publish(1, '京都民宿');
  const second = publish(2, '大阪民宿');
  const last = withdraw(3);
  await submit(call, first);
  await submit(call, first);
  await search(core, call, ['京都', '民泊'], first);
  await search(core, call, ['京都', '大阪']);
  await read(core, call, key, 'active', first);

  await call('submit', { ...second, body: { ...second.body, text: '改字' } }, 'INVALID_RECORD');
  await read(core, call, key, 'active', first);
  await submit(call, second);
  await search(core, call, ['京都']);
  await search(core, call, ['大阪'], second);
  await read(core, call, key, 'active', second);
  await submit(call, last);
  await submit(call, last);
  await search(core, call, ['大阪']);
  await read(core, call, key, 'withdrawn', last);
  await instance.stop();

  const restarted = await start(t, path);
  const again = await connect(restarted.url);
  await read(core, again, key, 'withdrawn', last);
  await again('submit', second, 'CONFLICT');
  await again('submit', publish(4, '大阪民宿'), 'CONFLICT');
  await search(core, again, ['民宿']);
  await restarted.stop('SIGINT');
}

test('116 independent release with fresh loopback-only processes', { timeout: 60_000 }, async t => {
  const kit = await isolatedRuntime(t);
  const { core, state, start, rejectStart } = kit;
  for (const [name, connect] of Object.entries({ home: fromHome, skill: fromGuide, mcp: fromMcp })) {
    await t.test(name + ' as the only entry, including retries and restart', async sub => {
      await singleEntry(sub, kit, name, connect);
    });
  }

  await t.test('one record across entries, invalid signatures, durable conflict and recovery', async sub => {
    const db = join(state, 'shared.sqlite');
    const firstRun = await start(sub, db);
    const home = await fromHome(firstRun.url);
    const guide = await fromGuide(firstRun.url);
    const mcp = await fromMcp(firstRun.url);
    const { key, publish, withdraw, outsideContract } = author(core);
    const other = author(core);
    const first = publish(1, '京都民宿');
    const second = publish(2, '大阪民宿');
    const withdrawal = withdraw(3);
    await submit(home, first);
    await search(core, guide, ['京都'], first);
    await read(core, mcp, key, 'active', first);

    for (const invalid of [
      { body: first.body },
      { ...first, body: { ...first.body, keywords: ['改词'] } },
      { ...first, body: { ...first.body, text: '异文' } },
      { ...first, signature: other.publish(1, '京都民宿').signature },
      { ...withdraw(2), signature: other.withdraw(2).signature },
      outsideContract({ ...second.body, audience: 'restricted' }),
      outsideContract({ ...second.body, contact: true }),
      outsideContract({ ...second.body, permit: 'synthetic-legacy' }),
    ]) {
      await guide('submit', invalid, 'INVALID_RECORD');
      await read(core, mcp, key, 'active', first);
    }
    await home('submit', publish(3, '跳版'), 'CONFLICT');
    await read(core, guide, key, 'active', first);
    await mcp('submit', publish(1, '同版异文'), 'CONFLICT');
    await read(core, home, key, 'conflict');
    await search(core, guide, ['京都']);
    await firstRun.stop('SIGKILL');

    const next = await start(sub, db);
    const api = await fromGuide(next.url);
    const tools = await fromMcp(next.url);
    await read(core, api, key, 'conflict');
    await tools('submit', first, 'CONFLICT');
    await search(core, tools, ['京都']);
    await submit(tools, second);
    await read(core, api, key, 'active', second);
    await api('submit', first, 'CONFLICT');
    await search(core, api, ['大阪'], second);

    const blocker = new DatabaseSync(db);
    try {
      blocker.exec('BEGIN IMMEDIATE');
      await api('submit', withdrawal, 'UNAVAILABLE');
      await tools('submit', withdrawal, 'UNAVAILABLE');
    } finally {
      blocker.close();
    }
    await read(core, tools, key, 'active', second);
    await submit(api, withdrawal);
    await read(core, tools, key, 'withdrawn', withdrawal);
    await next.stop();
    await assert.rejects(exchange(next.url, '/'), { code: 'ECONNREFUSED' });
  });

  await t.test('expired is distinct from missing, withdrawal wins at equal version', async sub => {
    const instance = await start(sub, join(state, 'expired.sqlite'));
    const api = await fromHome(instance.url);
    const { key, publish, withdraw } = author(core);
    await submit(api, publish(1, '京都民宿', { expiresAt: Date.now() - 1000 }));
    await read(core, api, key, 'expired');
    await search(core, api, ['京都']);
    const current = publish(2, '大阪民宿');
    await submit(api, current);
    const final = withdraw(2);
    await submit(api, final);
    await api('submit', current, 'CONFLICT');
    await read(core, api, key, 'withdrawn', final);
    await instance.stop();
  });

  await t.test('shutdown drains a started submission before releasing the database', async sub => {
    const db = join(state, 'drain.sqlite');
    const instance = await start(sub, db);
    const { key, publish } = author(core);
    const post = publish(1, '京都民宿');
    const body = Buffer.from(JSON.stringify(post));
    const req = request(instance.url + '/v1/submit', {
      method: 'POST', agent: false, signal: AbortSignal.timeout(6_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Expect: '100-continue' },
    });
    req.flushHeaders();
    await once(req, 'continue');
    req.write(body.subarray(0, 1));
    const response = once(req, 'response');
    const stopping = instance.stop();
    await delay(30);
    req.end(body.subarray(1));
    const [res] = await response;
    assert.equal(res.statusCode, 200);
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { ...key, version: 1, status: 'stored', scope: 'local' });
    await stopping;
    const restarted = await start(sub, db);
    await read(core, await fromHome(restarted.url), key, 'active', post);
    await restarted.stop();
  });

  await t.test('explicit origins, unsupported operations, exclusive writer and foreign store', async sub => {
    const db = join(state, 'operator.sqlite');
    const origin = 'https://directory.example';
    const alternatives = ['https://first.example', 'https://second.example'];
    const instance = await start(sub, db, '--origin', origin,
      '--alternative', alternatives[0], '--alternative', alternatives[1]);
    const info = await exchange(instance.url, '/', { headers: { Host: 'ignored.example' } });
    assert.equal(info.node, origin);
    assert.deepEqual(info.alternatives, alternatives);
    assert.equal(info.endpoints.mcp, origin + '/mcp');
    assert.deepEqual(await exchange(instance.url, '/v1/contact', { input: {}, status: 404 }),
      { error: 'UNSUPPORTED' });
    rejectStart(db);
    const busy = join(state, 'busy.sqlite');
    rejectStart(busy, { port: new URL(instance.url).port });
    const recovered = await start(sub, busy);
    await recovered.stop();
    await instance.stop();
    rejectStart(db, { extra: ['--origin', 'http://remote.example'] });
    rejectStart(db, { extra: ['--alternative', 'https://bad.example/path'] });
    const local = await start(sub, db, '--alternative', alternatives[0]);
    const localInfo = await exchange(local.url, '/', { headers: { Host: 'ignored.example' } });
    assert.equal(localInfo.node, local.url);
    assert.deepEqual(localInfo.alternatives, alternatives.slice(0, 1));
    await local.stop();

    const foreign = join(state, 'foreign.sqlite');
    const other = new DatabaseSync(foreign);
    other.exec('CREATE TABLE synthetic(id INTEGER)');
    other.close();
    const original = readFileSync(foreign);
    rejectStart(foreign);
    assert.ok(readFileSync(foreign).equals(original));
  });
});
