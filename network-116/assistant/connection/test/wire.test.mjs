import assert from 'node:assert/strict';
import test from 'node:test';
import { connect } from '../index.mjs';
import { fixture, sample, json } from './local.mjs';

const query = { terms: ['京都'], limit: 1 };
const empty = { records: [], cursor: null, scope: 'local' };

test('explicit gateway codes survive, diagnostics and inconsistent HTTP status do not', async t => {
  let status;
  let failure;
  const { node } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    json(res, failure, status);
  });
  const channel = await connect(node);
  for (const [code, expected] of [
    ['INVALID_INPUT', 400], ['INVALID_RECORD', 400], ['CONFLICT', 409], ['CAPACITY', 429],
    ['UNAVAILABLE', 503], ['FORBIDDEN', 403], ['UNSUPPORTED', 405],
  ]) {
    status = expected;
    failure = { error: code };
    await assert.rejects(channel.search(query), { code, message: code });
  }
  status = 503;
  for (failure of [{ error: 'CONFLICT' }, { error: 'private diagnostics' }, { error: 'CAPACITY', secret: 'x' }]) {
    await assert.rejects(channel.search(query), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  }
});

test('strict UTF-8, unambiguous JSON, complete writes, media and actual chunked byte limits', async t => {
  let response;
  const { node } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    res.setHeader('Content-Type', 'application/json');
    response(res);
  });
  const channel = await connect(node);
  for (response of [
    res => res.end('{"scope":"other","sco\\u0070e":"local","records":[],"cursor":null}'),
    res => res.end(Buffer.concat([Buffer.from('{"scope":"local","records":[],"cursor":"'), Buffer.from([255]), Buffer.from('"}')])),
    res => res.end('['.repeat(64) + ']'.repeat(64)),
    res => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(JSON.stringify(empty)),
    res => res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(JSON.stringify(empty)),
    res => res.writeHead(200, { 'Content-Length': 100000000 }).end('{}'),
    res => {
      res.write(' '.repeat(65536));
      res.write(' '.repeat(65536));
      res.end(JSON.stringify(empty));
    },
    res => {
      res.write('{"scope":');
      res.destroy();
    },
  ]) await assert.rejects(channel.search(query), { code: 'UNAVAILABLE' });
  response = res => res.end(JSON.stringify(empty));
  assert.deepEqual(await channel.search(query), empty);
});

test('lost receipt and interrupted request are not silently retried', async t => {
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    res.destroy();
  });
  const channel = await connect(node);
  await assert.rejects(channel.submit(sample().publish(1)), { code: 'UNAVAILABLE' });
  assert.deepEqual(calls.map(c => c.path), ['/', '/v1/submit']);
});

test('concurrent capacity is bounded without queuing and is released after completion', { timeout: 9000 }, async t => {
  const waiting = [];
  const full = Promise.withResolvers();
  const { node } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    if (waiting.length >= 32) return json(res, empty);
    waiting.push(res);
    if (waiting.length === 32) full.resolve();
  });
  const channels = await Promise.all(Array.from({ length: 5 }, () => connect(node)));
  const jobs = channels.slice(0, 4).flatMap(channel => Array.from({ length: 8 }, () => channel.search(query)));
  await full.promise;
  await assert.rejects(channels[0].search(query), { code: 'CAPACITY' });
  await assert.rejects(channels[4].search(query), { code: 'CAPACITY' });
  for (const res of waiting) json(res, empty);
  assert.equal((await Promise.all(jobs)).length, 32);
  assert.deepEqual(await channels[4].search(query), empty);
});

test('5 s deadline covers a response that starts but never completes', { timeout: 9000 }, async t => {
  const { node, calls } = await fixture(t, (path, res, info) => {
    if (path === '/') return json(res, info);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"status":');
  });
  const channel = await connect(node);
  const start = performance.now();
  await assert.rejects(channel.submit(sample().publish(1)), { code: 'UNAVAILABLE' });
  assert.ok(performance.now() - start >= 4800);
  assert.equal(calls.length, 2);
});
