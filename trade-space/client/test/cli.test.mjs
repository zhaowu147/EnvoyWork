import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, mkdtempDisposableSync, readFileSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import { start } from '../../gateway/index.mjs';
import { digest, generateIdentity, newId } from '../../protocol/client.mjs';
import { run } from '../index.mjs';
import { commands, local } from './host.mjs';

const fresh = () => mkdtempDisposableSync(join(tmpdir(), 'trade-client-'));
const rules = 'trade-3.1';

test('fresh private key files, portable identities and local rejection before connecting', async () => {
  using temp = fresh();
  const { dir, cli, key } = commands(temp.path);
  const address = await key('person');
  const path = join(dir, 'person');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.address, address);
  assert.deepEqual(Object.keys(saved).sort(), ['address', 'privateKey']);
  await cli(['keygen', '--key', 'person'], '', 'CONFLICT');
  assert.equal((await cli(['address', '--key', 'person'])).result.address, address);
  await cli(['address', '--key', 'person', '--key', 'person'], '', 'INVALID');
  await cli(['address', '--key', 'missing'], '', 'NOT_FOUND');
  await cli(['describe', '--origin', 'http://example.invalid'], '', 'INVALID');
  await cli(['describe', '--origin', 'http://127.0.0.1/#invite'], '', 'INVALID');
  chmodSync(path, 0o644);
  await cli(['address', '--key', 'person'], '', 'DENIED');
  chmodSync(path, 0o400);
  assert.equal((await cli(['address', '--key', 'person'])).result.address, address);
  symlinkSync(path, join(dir, 'alias'));
  await cli(['address', '--key', 'alias'], '', 'DENIED');
  await cli(['keygen', '--key', 'alias'], '', 'CONFLICT');
  linkSync(path, join(dir, 'copy'));
  await cli(['address', '--key', 'copy'], '', 'DENIED');
  saved.address = (await generateIdentity()).address;
  writeFileSync(join(dir, 'mixed'), JSON.stringify(saved), { mode: 0o600 });
  await cli(['address', '--key', 'mixed'], '', 'INVALID');
});

test('both entrances share permissions, grant scope, original bytes and review after closure', async () => {
  using temp = fresh();
  const { dir, cli, key, client } = commands(temp.path);
  const reviewer = await key('review');
  const seller = await key('seller');
  const buyer = await key('buyer');
  const agent = await key('agent');
  const site = await start({ dir: join(dir, 'state'), reviewer, mode: 'create', port: 0 });
  try {
    const owner = client(site, 'seller');
    const member = client(site, 'buyer', 'mcp');
    const delegated = client(site, 'agent', 'mcp', buyer);
    const inspect = client(site, 'review');
    const http = await cli(['describe', '--origin', site.origin]);
    const mcp = await cli(['describe', '--origin', site.origin, '--transport', 'mcp']);
    assert.deepEqual(http.result, mcp.result);
    assert.equal(http.result.reviewer, reviewer);
    assert.equal(http.result.provider, site.provider);

    const rid = (await cli(['id'])).result.id;
    const proposal = { op: 'create', title: 'Illustration review', role: 'seller', rules };
    writeFileSync(join(dir, 'proposal.json'), JSON.stringify(proposal));
    const created = await owner(['action', '--rid', rid, '--input', 'proposal.json']);
    const { space } = created.result;
    assert.equal(created.rid, rid);
    assert.deepEqual((await owner(['action', '--rid', rid], proposal)).result, created.result);
    await owner(['action', '--rid', rid], { ...proposal, role: 'buyer' }, 'CONFLICT');
    assert.equal((await member(['action'], { op: 'preview', space })).result.creator, seller);
    await member(['action'], { op: 'request', space, rules, creator: seller });
    const history = { op: 'history', space, after: 0 };
    await member(['action'], history, 'DENIED');
    await inspect(['action'], history, 'DENIED');
    await owner(['action'], { op: 'admit', space, candidate: buyer });
    await member(['action'], { op: 'grant', space, agent, until: Date.now() + 300_000 });
    const text = 'Café — 版 2 / a\u0308\n✓';
    const sent = await delegated(['action'], { op: 'say', text, space });
    const lookup = ['receipt', '--space', space, '--target', sent.rid];
    assert.deepEqual((await delegated(lookup)).result, sent.result);
    await delegated(['action'], { op: 'close', space }, 'DENIED');
    await member(lookup, '', 'NOT_FOUND');

    const bytes = Buffer.from([0, 1, 255, 47]);
    const revision = Buffer.alloc(1024 * 1024, 241);
    writeFileSync(join(dir, 'original.bin'), bytes);
    writeFileSync(join(dir, 'revision.bin'), revision);
    const first = await owner(['upload', '--space', space, '--input', 'original.bin']);
    const { file } = first.result;
    assert.equal(first.result.version, 1);
    assert.equal(first.result.digest, await digest(bytes));
    const update = ['upload', '--space', space, '--input', 'revision.bin', '--name', 'v2.bin',
      '--file', file, '--base', '1'];
    const second = await delegated(update);
    assert.equal(second.result.version, 2);
    assert.equal(second.result.digest, await digest(revision));
    await owner(update, '', 'CONFLICT');
    const download = ['download', '--space', space, '--file', file, '--version', '2'];
    await member([...download, '--output', 'bad', '--digest', first.result.digest], '', 'CONFLICT');
    assert.ok(!existsSync(join(dir, 'bad')));
    const read = await member([...download, '--output', 'restored', '--digest', second.result.digest]);
    assert.ok(!('content' in read.result));
    assert.equal(read.result.name, 'v2.bin');
    assert.ok(readFileSync(join(dir, 'restored')).equals(revision));
    await owner([...download, '--output', 'original.bin'], '', 'CONFLICT');
    assert.ok(readFileSync(join(dir, 'original.bin')).equals(bytes));

    await member(['action'], { op: 'revoke', space, agent });
    await delegated(lookup, '', 'DENIED');
    await delegated(['action'], history, 'DENIED');
    await owner(['action'], { op: 'close', space });
    await member(['action'], { op: 'say', space, text }, 'CONFLICT');
    const log = (await inspect(['action'], history)).result;
    assert.equal(log.state, 'closed');
    const event = log.events.find(e => e.op === 'say');
    assert.ok(event.actor === agent && event.as === buyer && event.data.text === text);
    await inspect(['download', '--space', space, '--file', file, '--version', '1', '--output', 'audit.bin']);
    assert.ok(readFileSync(join(dir, 'audit.bin')).equals(bytes));
    const audit = (await inspect(['action'], { op: 'audit', space, after: 0 })).result;
    assert.ok(audit.entries.some(e => e.file === file && e.version === 1));
  } finally {
    await site.close();
  }
});

test('a lost creation reply is recovered by the direct creator across restart with no replay', async () => {
  using temp = fresh();
  const { dir, key, client } = commands(temp.path);
  const reviewer = await key('review');
  await key('creator');
  await key('stranger');
  const config = { dir: join(dir, 'state'), reviewer, port: 0 };
  const site = await start({ ...config, mode: 'create' });
  const rid = newId();
  let submitted = 0;
  let committed;
  const relay = await local((req, res) => {
    const upstream = request(site.origin + req.url, {
      method: req.method, headers: { ...req.headers, host: new URL(site.origin).host }, agent: false,
    }, async reply => {
      if (req.url === '/v1/action') {
        submitted++;
        const chunks = [];
        for await (const chunk of reply) chunks.push(chunk);
        committed = JSON.parse(Buffer.concat(chunks));
        res.destroy();
      } else {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      }
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  try {
    const create = client({ origin: relay.origin, provider: site.provider }, 'creator');
    const missing = await create(['action', '--rid', rid], {
      op: 'create', rules, title: 'Layout check', role: 'buyer',
    }, 'UNAVAILABLE');
    assert.ok(missing.uncertain && missing.rid === rid);
    assert.equal(submitted, 1);
    assert.ok(committed.ok);
  } finally {
    await relay.close();
    await site.close();
  }

  const reopened = await start({ ...config, mode: 'existing' });
  try {
    assert.equal(reopened.provider, site.provider);
    const owner = client(reopened, 'creator', 'mcp');
    const lookup = ['receipt', '--target', rid];
    const recovered = await owner(lookup);
    assert.notEqual(recovered.rid, rid);
    assert.deepEqual(recovered.result, committed.result);
    const { space } = recovered.result;
    const list = await owner(['action'], { op: 'list', after: '' });
    assert.equal(list.result.spaces.length, 1);
    assert.equal(list.result.spaces[0].space, space);
    await client(reopened, 'stranger')(lookup, '', 'NOT_FOUND');
    const closed = await owner(['action'], { op: 'close', space });
    await owner(['receipt', '--target', closed.rid], '', 'DENIED');
    assert.deepEqual((await owner(['receipt', '--target', closed.rid, '--space', space])).result, closed.result);
  } finally {
    await reopened.close();
  }
});

test('bad inputs and pins stop locally, and incomplete or modified responses cannot publish files', async () => {
  using temp = fresh();
  const { dir, key, client } = commands(temp.path);
  await key('person');
  await key('other');
  const provider = newId();
  const reviewer = (await generateIdentity()).address;
  const space = newId();
  const file = newId();
  let calls = 0;
  let signed = 0;
  let fault;
  let secretSeen = false;
  const contents = Buffer.from('sample');
  const checksum = await digest(contents);
  const service = await local(async (req, res) => {
    calls++;
    res.setHeader('Content-Type', 'application/json');
    if (fault === 'overload') {
      res.writeHead(429);
      return res.end(JSON.stringify({ ok: false, error: 'LIMIT' }));
    }
    if (req.url === '/v1/provider') {
      return res.end(JSON.stringify({ v: 1, provider, rules, policy: 'Inspect shared data.', reviewer }));
    }
    signed++;
    let text = '';
    for await (const chunk of req) text += chunk.toString('utf8');
    secretSeen ||= text.includes('privateKey') || text.includes(JSON.parse(readFileSync(join(dir, 'person'))).privateKey);
    if (fault === 'redirect') {
      res.writeHead(307, { location: '/redirected' });
      return res.end();
    }
    if (fault === 'wrong-space') return res.end(JSON.stringify({ ok: true, result: { space: newId(), seq: 4 } }));
    const result = {
      file, version: 2, size: contents.length, digest: checksum,
      name: 'bytes', content: contents.toString('base64'),
    };
    if (fault === 'wrong-bytes') result.content = Buffer.from('change').toString('base64');
    if (fault === 'wrong-version') result.version = 1;
    if (fault === 'wrong-file') result.file = newId();
    if (fault === 'wrong-size') result.size++;
    if (fault === 'bad-padding') result.content += '=';
    res.end(JSON.stringify({ ok: true, result }));
  });
  try {
    const user = client({ origin: service.origin, provider }, 'person');
    const list = { op: 'list', after: '' };
    await user(['action'], '{"op":"create","op":"list","after":""}', 'INVALID');
    await user(['action'], Buffer.from([0xff]), 'INVALID');
    await user(['action'], { ...list, privateKey: 'forbidden' }, 'INVALID');
    await user(['upload', '--input', 'person', '--space', space], '', 'DENIED');
    await user(['upload', '--input', 'other', '--space', space], '', 'DENIED');
    writeFileSync(join(dir, 'large'), Buffer.alloc(1024 * 1024 + 1));
    await user(['upload', '--input', 'large', '--space', space], '', 'LIMIT');
    await user(['upload', '--input', 'large', '--space', space, '--file', file], '', 'INVALID');
    assert.equal(calls, 0);

    const mismatch = client({ origin: service.origin, provider: newId() }, 'person');
    await mismatch(['action'], list, 'CONFLICT');
    assert.equal(calls, 1);
    assert.equal(signed, 0);
    for (fault of ['wrong-file', 'wrong-version', 'wrong-size', 'wrong-bytes', 'bad-padding']) {
      await user(['download', '--space', space, '--file', file, '--version', '2', '--output', 'unsafe'],
        '', 'UNAVAILABLE');
      assert.ok(!existsSync(join(dir, 'unsafe')));
    }
    for (fault of ['redirect', 'wrong-space']) {
      const result = await user(['action'], { op: 'say', text: 'Draft', space }, 'UNAVAILABLE');
      assert.ok(result.uncertain);
    }
    assert.equal(signed, 7);
    assert.ok(!secretSeen);
    fault = 'overload';
    for (const transport of ['http', 'mcp']) {
      const refused = await client({ origin: service.origin, provider }, 'person', transport)(['action'], list, 'LIMIT');
      assert.ok(!refused.uncertain);
    }
    assert.equal(signed, 7);
  } finally {
    await service.close();
  }
});

test('a short byte-limited history page resumes without gaps on both transports', async () => {
  using temp = fresh();
  const { dir, key, client } = commands(temp.path);
  const reviewer = await key('review');
  const creator = await key('buyer');
  const candidate = await key('seller');
  const site = await start({ dir: join(dir, 'state'), reviewer, mode: 'create', port: 0 });
  try {
    const buyer = client(site, 'buyer');
    const seller = client(site, 'seller', 'mcp');
    const { space } = (await buyer(['action'], { op: 'create', rules, title: 'Review', role: 'buyer' })).result;
    await seller(['action'], { op: 'request', rules, space, creator });
    const { seq } = (await buyer(['action'], { op: 'admit', space, candidate })).result;
    const text = '\u0000'.repeat(8192);
    const args = ['action', '--key', join(dir, 'buyer'), '--origin', site.origin, '--provider', site.provider];
    for (let i = 0; i < 41; i++) {
      const action = { op: 'say', space, text: i === 40 ? 'Final' : text };
      const added = await run(args, Readable.from([Buffer.from(JSON.stringify(action))]));
      assert.equal(added.ok, true);
    }
    let httpPages;
    for (const call of [buyer, client(site, 'buyer', 'mcp')]) {
      let after = seq;
      const pages = [];
      const events = [];
      while (after !== null) {
        const page = (await call(['action'], { op: 'history', space, after })).result;
        assert.ok(page.events.length > 0 && page.events.length <= 40);
        pages.push(page);
        events.push(...page.events);
        assert.ok(events.length <= 41);
        if (page.next !== null) {
          assert.ok(page.next > after);
          assert.equal(page.next, page.events.at(-1).seq);
        }
        after = page.next;
      }
      assert.ok(pages[0].events.length < 40 && pages.length > 1);
      if (httpPages) assert.ok(isDeepStrictEqual(pages, httpPages));
      else httpPages = pages;
      assert.equal(events.length, 41);
      assert.ok(events.every((event, i) => event.seq === seq + i + 1
        && event.data.text === (i === 40 ? 'Final' : text)));
    }
  } finally {
    await site.close();
  }
});
