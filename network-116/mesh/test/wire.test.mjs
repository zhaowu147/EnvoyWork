import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOwner, pairId, signPost, toHead } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { epoch, item, server, until } from './helpers.mjs';

test('a waiting withdrawal carries the raw generation and both positions; empty wake still reads state', async t => {
  const f = await server(t);
  f.source.withdraw.push(item('gone', 'withdraw'));
  f.source.state.push(item('before'));
  let held;
  f.answer = (input, res) => {
    const answer = f.source.changes(input);
    if (!input.wait) return answer;
    held = () => res.end(JSON.stringify(answer));
  };
  const worker = f.start();
  await until(() => !!held);
  const wait = f.source.calls.at(-1);
  assert.deepEqual(Object.keys(wait).sort(), ['after', 'lane', 'limit', 'wait']);
  assert.equal(wait.lane, 'withdraw');
  assert.equal(wait.after, 1);
  assert.ok(wait.wait.epoch === f.source.epoch);
  assert.equal(wait.wait.state, 1);
  f.source.state.push(item('during-wait'));
  held();
  await until(() => f.index.progress(f.node, 'state').after === 2);
  assert.equal(worker.stats().failures, 0);
  assert.ok(f.source.calls.filter(c => c.lane === 'state').every(c => !c.wait));
});

test('nonwaiting peers recover after refusing wait and repeated early empty responses slow down', async t => {
  const f = await server(t);
  let refused = 0;
  const preferences = [];
  f.answer = (input, res) => {
    const page = f.source.changes(input);
    preferences.push(res.req.headersDistinct.prefer);
    if (!input.wait) return page;
    refused++;
    res.writeHead(400).end();
  };
  const worker = f.start();
  await until(() => refused > 0);
  f.source.state.push(item('after'));
  await until(() => worker.stats().items === 1);
  const calls = f.source.calls.length;
  await sleep(900);
  assert.ok(f.source.calls.length - calls <= 8);
  assert.equal(refused, 1);
  assert.deepEqual(preferences.filter(Boolean), [['wait=30']]);
  assert.ok(f.source.calls.slice(3).every(input => !input.wait));
  assert.equal(f.index.writes.length, 3);
});

test('a partial wait reply cannot extend the 31.5-second deadline or advance either cursor', async t => {
  const f = await server(t);
  f.source.withdraw.push(item('first', 'withdraw'));
  f.source.state.push(item('second'));
  let started, closed, extra;
  t.after(() => clearTimeout(extra));
  f.answer = (input, res) => {
    const page = f.source.changes(input);
    if (!input.wait || started) return page;
    started = performance.now();
    res.once('close', () => { closed = performance.now(); });
    res.write('{');
    extra = setTimeout(() => res.write(' '), 10_000);
  };
  const worker = f.start();
  await until(() => !!started);
  await until(() => !!closed, 34_000);
  assert.ok(closed - started >= 31_000 && closed - started < 34_000);
  assert.equal(f.index.progress(f.node, 'withdraw').after, 1);
  assert.equal(f.index.progress(f.node, 'state').after, 1);
  assert.equal(f.index.writes.length, 2);
  f.source.withdraw.push(item('new', 'withdraw'));
  await until(() => f.index.progress(f.node, 'withdraw').after === 2);
  assert.deepEqual(f.source.calls[3], { lane: 'withdraw', after: 1, limit: 32 });
  assert.equal(worker.stats().failures, 1);
  t.diagnostic('stalled wait disconnected after ' + (closed - started).toFixed(1) + ' ms');
});

test('a bad or expired card, wrong capability or redirect cannot authorize any changes', async t => {
  const target = await server(t);
  const other = createOwner();
  const cases = [
    (info, res) => { res.writeHead(302, { Location: target.node }).end(); },
    info => { info.mesh.card.body.epoch = epoch(); return info; },
    info => { info.node = target.node; return info; },
    info => { info.mail = { version: 1, key: other.owner }; return info; },
    info => {
      const now = Date.now();
      info.mesh.card = signCard({ ...info.mesh.card.body, key: other.owner,
        at: now - 10_000, until: now - 1 }, other.privateKey);
      return info;
    },
    (info, res) => { res.end('{"a":0,"\\u0061":1}'); },
  ];
  for (const change of cases) {
    const f = await server(t);
    f.describe = res => change(f.info(), res);
    const worker = f.start();
    await until(() => worker.stats().failures > 0);
    await worker.stop();
    assert.equal(f.source.calls.length + f.index.writes.length + f.index.merges.length, 0);
  }
  assert.equal(target.gets + target.unexpected, 0);
});

test('a service key change during an open poll is detected before the next nonempty merge', async t => {
  const f = await server(t);
  f.answer = input => {
    if (input.wait) f.rotate();
    if (input.lane === 'state' && f.source.calls.length >= 3) f.source.state.push(item('untrusted'));
    return f.source.changes(input);
  };
  const worker = f.start();
  await until(() => worker.stats().failures > 0);
  assert.equal(f.index.progress(f.node, 'state').after, 0);
  assert.equal(f.index.merges.length, 0);
});

test('oversize, redirects, duplicate members, broken JSON or mixed lanes cannot advance a page', async t => {
  const target = await server(t);
  const cases = [
    (p, res) => { res.writeHead(307, { Location: target.node }).end(); },
    (p, res) => { res.writeHead(200, { 'content-length': 65_537 }).end(); },
    (p, res) => { res.writeHead(200, { 'content-encoding': 'gzip' }).end('{}'); },
    (p, res) => { res.end(JSON.stringify(p).replace('"next":0', '"next":0,"next":0')); },
    (p, res) => { res.end(JSON.stringify(p).replace('"next":0', '"next":0.0')); },
    (p, res) => { res.end(Buffer.from([0xff])); },
    p => ({ ...p, more: true }),
    p => ({ ...p, next: 1 }),
    p => ({ ...p, next: 1, items: [item('wrong')] }),
    p => ({ ...p, next: 33, items: Array(33).fill(item('many', 'withdraw')) }),
    p => {
      const invalid = item('bad', 'withdraw');
      invalid.record.body.version++;
      return { ...p, next: 1, items: [invalid] };
    },
  ];
  for (const change of cases) {
    const f = await server(t);
    f.answer = (input, res) => change(f.source.changes(input), res);
    const worker = f.start();
    await until(() => worker.stats().failures > 0);
    await worker.stop();
    assert.equal(f.index.writes.length + f.index.merges.length, 0);
  }
  assert.equal(target.gets + target.unexpected, 0);
});

test('ordinary timeout recovers from the same cursor; stopping a stalled response does not wait for a timer', async t => {
  const f = await server(t);
  let directElapsed;
  f.answer = (input, res) => {
    const page = f.source.changes(input);
    if (f.source.calls.length === 1 || input.wait) {
      if (!input.wait) {
        const started = performance.now();
        res.once('close', () => { directElapsed = performance.now() - started; });
      }
      res.writeHead(200);
      res.write('{');
      return;
    }
    return page;
  };
  const worker = f.start();
  await until(() => f.source.calls.some(input => input.wait));
  assert.ok(directElapsed >= 1400 && directElapsed < 2500);
  assert.equal(worker.stats().failures, 1);
  assert.equal(f.source.calls[1].after, 0);
  assert.ok(!f.source.calls[1].wait);
  const start = performance.now();
  await worker.stop();
  assert.ok(performance.now() - start < 500);
  const count = f.source.calls.length;
  await sleep(100);
  assert.equal(f.source.calls.length, count);
});

test('32 fully escaped posts from multiple groups fit the byte cap and keep their original signatures', async t => {
  const f = await server(t);
  const keywords = Array.from({ length: 16 }, (_, i) =>
    '\x01'.repeat(94) + String(i).padStart(2, '0'));
  const second = pairId('https://east.test', 'https://west.test');
  for (let i = 0; i < 32; i++) {
    f.source.state.push(item('id' + i, 'publish', i % 2 ? second : undefined, {
      text: '\x01'.repeat(4096), keywords,
    }));
  }
  const worker = f.start();
  await until(() => f.index.merges.length === 32);
  await worker.stop();
  assert.ok(worker.stats().bytes > 1024 * 1024);
  assert.equal(worker.stats().failures, 0);
  assert.ok(f.index.merges.every((entry, i) =>
    entry.record.signature === f.source.state[i].record.signature));
  t.diagnostic('32 large signed items plus initial cards and empty withdrawal '
    + worker.stats().bytes + ' received bytes');
});

test('expired and competing heads travel without post text, while an expired full post is refused', async t => {
  const f = await server(t);
  const { owner, privateKey } = createOwner();
  const body = { ...item('fork').record.body, owner };
  const a = toHead(signPost(body, privateKey));
  const b = toHead(signPost({ ...body, text: 'other' }, privateKey));
  const expired = item('old', 'publish', undefined, { expiresAt: 1 });
  f.source.state.push({ conflict: [a, b] }, { expired: toHead(expired.record) });
  const worker = f.start();
  await until(() => f.index.progress(f.node, 'state').after === 2);
  assert.ok(f.index.merges.every(value => !JSON.stringify(value).includes('"text"')));
  f.source.state.push(expired);
  await until(() => worker.stats().failures > 0);
  assert.equal(f.index.progress(f.node, 'state').after, 2);
  assert.equal(f.index.merges.length, 2);
});
