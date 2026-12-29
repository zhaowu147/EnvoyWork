// This driver is copied beside the extracted product, never into it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { cli, connect, loseReply, newParty, pressure, refuseOpen, service } from './wire.mjs';

const report = {
  ok: false, phase: 'start', roles: 0, overflows: 0, released: 0, http: 0, mcp: 0,
  refusals: 0, recovered: 0, expired: 0, responses: 0, responseBytes: 0, pages: 0, bytesVerified: 0,
};
const rules = 'trade-3.1';
const day = 86_400_000;
const scratch = join(process.cwd(), 'work');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const history = space => ({ op: 'history', space, after: 0 });
const list = { op: 'list', after: '' };
const audit = space => ({ op: 'audit', space, after: 0 });
const receipt = (space, target) => ({ op: 'receipt', space, target });
const change = (space, text) => ({ op: 'say', space, text });
const close = space => ({ op: 'close', space });

async function pages(person, action, field) {
  const items = [];
  let after = action.after;
  for (let page = 0; page < 5; page++) {
    const result = await person.act({ ...action, after });
    report.pages++;
    const rows = result[field];
    assert.ok(rows.length <= 40);
    for (const item of rows) {
      const id = field === 'spaces' ? item.space : item.seq;
      assert.ok(id > after);
      after = id;
      items.push(item);
    }
    if (result.next === null) return items;
    assert.ok(rows.length > 0);
    assert.equal(result.next, after);
  }
  assert.fail('Unexpected pagination');
}

async function checkFile(person, get, bytes, name) {
  const result = await person.act(get);
  assert.deepEqual(result, { file: get.file, version: get.version, name, size: bytes.length,
    digest: hash(bytes), content: bytes.toString('base64') });
  report.bytesVerified += bytes.length;
}

async function runRole(client, role) {
  report.phase = 'start_' + role;
  const dir = join(scratch, role);
  const host = { client };
  const owner = await newParty(host, 'http');
  const peer = await newParty(host, 'mcp');
  const other = await newParty(host, 'http');
  const operator = await newParty(host, 'mcp');
  const agent = await newParty(host, 'http');
  const onBehalf = agent.represent(peer.address);
  assert.equal(new Set([owner, peer, other, operator, agent].map(p => p.address)).size, 5);
  const creator = owner.address;
  const reviewer = operator.address;
  let site;
  async function start(mode, signal) {
    if (site) {
      const previous = site;
      site = null;
      await previous.stop(signal);
    }
    site = await service(dir, reviewer, mode);
    if (mode === 'existing') assert.equal(site.provider, host.provider);
    host.provider = site.provider;
    host.wire = connect(site, report);
    await host.wire.discover(reviewer);
  }
  try {
    await start('create');
    report.phase = 'exclusive_store';
    refuseOpen(dir, reviewer, 'UNAVAILABLE');
    report.phase = 'lost_create';
    const create = { op: 'create', title: '  Museum guide · Café  ', role, rules };
    const first = await owner.packet(create);
    await loseReply(site.origin, first);
    const creation = { op: 'receipt', target: first.rid };
    const created = await owner.act(creation);
    report.recovered++;
    const { space, expires } = created;
    assert.match(space, /^[a-f0-9]{32}$/);
    assert.equal(created.seq, 1);
    assert.deepEqual(await host.wire.send(first, 'mcp'), created);
    assert.equal((await owner.act(list)).spaces.length, 1);
    await peer.refuse(creation, 'NOT_FOUND');
    await operator.refuse(create);
    await host.wire.send(await owner.packet({ ...create, role: role === 'buyer' ? 'seller' : 'buyer' },
      { rid: first.rid }), 'http', ['CONFLICT']);

    report.phase = 'invitation';
    const preview = { op: 'preview', space };
    const joinRequest = { op: 'request', space, creator, rules };
    const admit = { op: 'admit', space, candidate: peer.address };
    assert.deepEqual(await peer.act(preview), { space, creator, role, expires, rules });
    assert.deepEqual(await other.act(preview), await peer.act(preview));
    await owner.refuse(admit, 'CONFLICT');
    await peer.refuse({ ...joinRequest, creator: other.address });
    await owner.refuse(joinRequest);
    await operator.refuse(joinRequest);
    await other.act(joinRequest);
    await peer.act(joinRequest);
    await peer.refuse(joinRequest, 'CONFLICT');
    await peer.refuse(admit);
    await operator.refuse(history(space));
    await operator.refuse(audit(space));
    for (const reader of [other, peer, operator]) {
      assert.deepEqual(await reader.act(list), { spaces: [], next: null });
      await reader.refuse(history(space));
    }
    const waiting = await owner.act(history(space));
    assert.equal(waiting.state, 'waiting');
    assert.equal(waiting.peer, null);
    assert.deepEqual(waiting.events.map(e => e.actor), [creator, other.address, peer.address]);
    assert.equal(expires, waiting.events[0].at + day);
    await owner.act(admit);
    await owner.refuse(admit, 'CONFLICT');
    await other.refuse(history(space));
    await other.refuse(change(space, 'An unsolicited reply'));
    await peer.refuse(preview, 'CONFLICT');
    await operator.refuse(change(space, 'Review only'));
    await peer.refuse(audit(space));
    const visible = await peer.act(history(space));
    assert.equal(visible.state, 'open');
    assert.equal(visible.peer, peer.address);
    assert.equal(JSON.stringify(visible).includes(other.address), false);
    assert.equal((await operator.act(list)).spaces[0].space, space);
    assert.deepEqual((await operator.act(history(space))).events.slice(0, 3), waiting.events);

    report.phase = 'independent_provider';
    const foreign = await service(join(scratch, role + '-other'), other.address, 'create');
    try {
      assert.notEqual(foreign.provider, host.provider);
      const remote = connect(foreign, report);
      await remote.discover(other.address);
      // The packet remains intact, signed for the first provider.
      await remote.send(first, 'mcp', ['INVALID']);
      const at = person => action => person.packet(action, {}, foreign.provider);
      const elsewhere = async (person, action) => remote.send(await at(person)(action), 'http');
      assert.deepEqual(await elsewhere(owner, list), { spaces: [], next: null });
      const second = (await elsewhere(owner, create)).space;
      await elsewhere(peer, { ...joinRequest, space: second });
      await elsewhere(owner, { ...admit, space: second });
      assert.equal((await elsewhere(other, history(second))).state, 'open');
      await remote.send(await at(operator)(history(second)), 'http', ['DENIED']);
      await other.refuse(history(space));
    } finally {
      await foreign.stop();
    }

    report.phase = 'signed_messages';
    const wording = '  Please preserve Cafe\u0301.\r\nCan you revise the final line?  ';
    const signed = await owner.packet(change(space, wording));
    await host.wire.send({ ...signed, action: change(space, wording.trim()) }, 'http', ['INVALID']);
    await host.wire.send({ ...signed, actor: 'ew1:' + signed.actor.slice(7) }, 'mcp', ['INVALID']);
    await host.wire.send({ ...signed, provider: client.newId() }, 'http', ['INVALID']);
    await host.wire.send(await peer.packet(history(space), { at: Date.now() - 301_000 }), 'mcp', ['EXPIRED']);
    const denied = await host.wire.exchange('/v1/action', JSON.stringify(signed), { Origin: 'http://127.0.0.1:1' });
    assert.equal(denied.status, 403);
    const said = await host.wire.send(signed, 'http');
    assert.deepEqual(await host.wire.send(signed, 'mcp'), said);
    assert.deepEqual(await owner.act(receipt(space, signed.rid)), said);
    await owner.refuse({ op: 'receipt', target: signed.rid });
    await peer.refuse(receipt(space, signed.rid), 'NOT_FOUND');
    await peer.act(change(space, 'Yes. The revised file will keep the original accents.'));
    assert.equal((await peer.act(history(space))).events.find(e => e.seq === said.seq).data.text, wording);

    report.phase = 'grant_scope';
    const otherSpace = (await owner.act(create)).space;
    await peer.act({ ...joinRequest, space: otherSpace });
    await owner.act({ ...admit, space: otherSpace });
    const grant = { op: 'grant', space, agent: agent.address, until: Date.now() + 600_000 };
    const revoke = { op: 'revoke', space, agent: agent.address };
    for (const person of [owner, peer, operator]) await peer.refuse({ ...grant, agent: person.address });
    await peer.act(grant);
    const allowed = await onBehalf.packet(history(space));
    const delegatedView = await host.wire.send(allowed, 'http');
    assert.equal(JSON.stringify(delegatedView).includes(other.address), false);
    await onBehalf.refuse(history(otherSpace));
    await onBehalf.refuse(list);
    await onBehalf.refuse(close(space));
    await onBehalf.refuse(grant);
    await onBehalf.refuse(revoke);
    await onBehalf.refuse(admit);
    await agent.refuse(history(space));
    await agent.represent(creator).refuse(history(space));
    const note = await onBehalf.act(change(space, 'Here is the revised caption.'));
    await owner.refuse(receipt(otherSpace, signed.rid), 'NOT_FOUND');

    report.phase = 'versions';
    const file = client.newId();
    const original = Buffer.from([0, 13, 10, 255, 127, 1, 0]);
    const revised = Buffer.alloc(1024 * 1024, 0xc3);
    revised.set(original);
    const name = 'Caption · Café.bin';
    const put = { op: 'put', space, file, base: 0, name, content: original.toString('base64') };
    const get = { op: 'get', space, file, version: 1 };
    const second = { ...get, version: 2 };
    const v1 = await owner.act(put);
    assert.deepEqual(v1, { space, file, version: 1, digest: hash(original), seq: note.seq + 1 });
    await checkFile(onBehalf, get, original, name);
    await other.refuse(get);
    await peer.refuse({ ...get, space: otherSpace }, 'NOT_FOUND');
    await operator.refuse({ ...get, space: otherSpace }, 'NOT_FOUND');
    await operator.refuse(put);
    await peer.refuse(put, 'CONFLICT');
    const revision = { ...put, base: 1, content: revised.toString('base64') };
    await assert.rejects(onBehalf.packet({ ...revision,
      content: Buffer.alloc(revised.length + 1).toString('base64') }), { code: 'INVALID' });
    const upload = await onBehalf.packet(revision);

    await pressure(site.origin, upload, allowed, report);
    report.phase = 'interrupted_upload_receipt';
    await onBehalf.refuse(receipt(space, upload.rid), 'NOT_FOUND');
    report.phase = 'interrupted_upload_version';
    await owner.refuse(second, 'NOT_FOUND');
    report.phase = 'lost_revision';
    await loseReply(site.origin, upload);
    await start('existing', 'SIGKILL');
    const recovered = await onBehalf.act(receipt(space, upload.rid));
    assert.deepEqual(recovered, { space, file, version: 2, digest: hash(revised), seq: v1.seq + 1 });
    report.recovered++;
    assert.deepEqual(await host.wire.send(upload, 'mcp'), recovered);
    await peer.refuse(receipt(space, upload.rid), 'NOT_FOUND');
    await agent.refuse(receipt(space, upload.rid), 'NOT_FOUND');
    await owner.refuse(revision, 'CONFLICT');
    await checkFile(peer, get, original, name);
    await checkFile(owner, second, revised, name);

    report.phase = 'revocation';
    await owner.refuse(revoke);
    await peer.act(revoke);
    for (const stale of [allowed, upload]) await host.wire.send(stale, 'mcp', ['DENIED']);
    await onBehalf.refuse(receipt(space, upload.rid));
    await onBehalf.refuse(change(space, 'Old permission'));
    await onBehalf.refuse(get);

    report.phase = 'paginated_history';
    const series = Array.from({ length: 41 }, (_, i) => 'Revision note ' + (i + 1));
    for (const text of series) await owner.act(change(space, text));
    const events = await pages(owner, history(space), 'events');
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
    assert.deepEqual(events.slice(-series.length).map(e => e.data.text), series);
    assert.equal(events.filter(e => e.op === 'say' && e.data.text === wording).length, 1);
    assert.ok(events.every(e => Number.isSafeInteger(e.at) && !Object.hasOwn(e.data, 'content')));
    const files = events.filter(e => e.op === 'put');
    assert.deepEqual(files.map(e => [e.actor, e.as]), [[creator, creator], [agent.address, peer.address]]);
    assert.deepEqual(files.map(e => e.data), [original, revised].map((bytes, base) => ({
      file, base, name, version: base + 1, size: bytes.length, digest: hash(bytes),
    })));
    assert.deepEqual(await pages(peer, history(space), 'events'), events.filter(e => e.actor !== other.address));

    report.phase = 'close_and_review';
    await peer.act(grant);
    await checkFile(onBehalf, get, original, name);
    await (role === 'buyer' ? peer : owner).act(close(space));
    await onBehalf.refuse(history(space));
    await onBehalf.refuse(get);
    await owner.refuse(change(space, 'Closed'), 'CONFLICT');
    await peer.refuse(grant, 'CONFLICT');
    await owner.refuse(admit, 'CONFLICT');
    await peer.refuse(put, 'CONFLICT');
    await operator.refuse(close(space));
    const closed = await pages(owner, history(space), 'events');
    assert.deepEqual(closed.slice(0, -2), events);
    assert.deepEqual(closed.slice(-2).map(e => e.op), ['grant', 'close']);
    assert.deepEqual(await pages(operator, history(space), 'events'), closed);
    await checkFile(operator, get, original, name);
    await checkFile(operator, second, revised, name);
    const entries = await pages(operator, audit(space), 'entries');
    assert.ok(entries.every(e => e.actor === reviewer && e.space === space && Number.isSafeInteger(e.at)));
    assert.deepEqual(entries.filter(e => e.op === 'get').map(e => [e.file, e.version]), [[file, 1], [file, 2]]);
    assert.ok(entries.some(e => e.op === 'history'));
    await owner.refuse(audit(space));

    report.phase = 'reopen_closed';
    await site.stop();
    site = null;
    refuseOpen(dir, other.address, 'DENIED');
    await start('existing');
    await host.wire.send(allowed, 'http', ['DENIED']);
    assert.deepEqual((await pages(operator, audit(space), 'entries')).slice(0, entries.length), entries);
    assert.deepEqual(await pages(owner, history(space), 'events'), closed);
    assert.equal((await peer.act(history(space))).state, 'closed');
    await checkFile(peer, get, original, name);
    await checkFile(operator, second, revised, name);
    await checkFile(operator, get, original, name);
    await other.refuse(history(space));
    await owner.act(close(otherSpace));

    report.phase = 'cancel_waiting';
    const waitingId = (await owner.act(create)).space;
    await peer.act({ ...joinRequest, space: waitingId });
    await peer.refuse(close(waitingId));
    await owner.act(close(waitingId));
    await owner.refuse({ ...admit, space: waitingId }, 'CONFLICT');
    await operator.refuse(history(waitingId));
    await operator.refuse(audit(waitingId));
    const inspected = await pages(operator, list, 'spaces');
    assert.deepEqual(inspected.map(e => e.space), [space, otherSpace].sort());
    assert.ok(inspected.every(e => e.state === 'closed'));

    report.phase = 'cli';
    const home = join(scratch, role + '-host');
    mkdirSync(home, { mode: 0o700 });
    const key = join(home, 'owner.json');
    const person = cli(home, ['keygen', '--key', key]).result.address;
    assert.equal(cli(home, ['address', '--key', key]).result.address, person);
    const common = ['--origin', site.origin, '--provider', host.provider, '--key', key];
    const invited = cli(home, ['action', ...common, '--transport', 'mcp'], JSON.stringify(create));
    const located = cli(home, ['receipt', ...common, '--target', invited.rid]);
    assert.deepEqual(located.result, invited.result);
    const room = invited.result.space;
    await other.act({ ...joinRequest, space: room, creator: person });
    cli(home, ['action', ...common], JSON.stringify({ ...admit, space: room, candidate: other.address }));
    const path = join(home, 'source.bin');
    const output = join(home, 'verified.bin');
    writeFileSync(path, original, { flag: 'wx', mode: 0o600 });
    const uploaded = cli(home, ['upload', ...common, '--space', room, '--input', path]).result;
    assert.equal(uploaded.digest, hash(original));
    await checkFile(other, { ...get, space: room, file: uploaded.file }, original, 'source.bin');
    cli(home, ['download', ...common, '--transport', 'mcp', '--space', room,
      '--file', uploaded.file, '--version', '1', '--output', output, '--digest', uploaded.digest]);
    assert.ok(readFileSync(output).equals(original));
    await other.act(close(room));
    report.roles++;
  } finally {
    if (site) await site.stop();
  }
}

// Only this disposable driver sees the test clock. The release runs its
// unmodified gateway and durable store. All observations go over loopback.
async function expiry(client) {
  report.phase = 'expiry';
  const { start } = await import('./release/gateway/index.mjs');
  const host = { client };
  const creator = await newParty(host, 'http');
  const peer = await newParty(host, 'mcp');
  const delegate = (await newParty(host, 'http')).represent(creator.address);
  const reviewer = (await newParty(host, 'mcp')).address;
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  let site;
  try {
    site = await start({ dir: join(scratch, 'deadline'), mode: 'create', reviewer, port: 0 });
    host.provider = site.provider;
    host.wire = connect(site, report);
    await host.wire.discover(reviewer);
    const invite = { op: 'create', title: 'Time window', role: 'seller', rules };
    const joinRequest = { op: 'request', creator: creator.address, rules };
    const admit = { op: 'admit', candidate: peer.address };
    const held = await creator.act(invite);
    await peer.act({ ...joinRequest, space: held.space });
    const { space } = await creator.act(invite);
    await peer.act({ ...joinRequest, space });
    await creator.act({ ...admit, space });
    await creator.act({ op: 'grant', space, agent: delegate.address, until: now + 60_000 });
    const read = await delegate.packet(history(space));
    await host.wire.send(read, 'mcp');
    mock.timers.setTime(now + 60_000);
    await host.wire.send(read, 'http', ['EXPIRED']);
    await delegate.refuse(change(space, 'Out of time'), 'EXPIRED');
    mock.timers.setTime(held.expires - 1);
    assert.equal((await peer.act({ op: 'preview', space: held.space })).expires, now + day);
    mock.timers.setTime(held.expires);
    await peer.refuse({ op: 'preview', space: held.space }, 'EXPIRED');
    await creator.refuse({ ...admit, space: held.space }, 'EXPIRED');
    await delegate.represent(delegate.address).refuse({ ...joinRequest, space: held.space }, 'EXPIRED');
    await peer.refuse(history(held.space));
    assert.equal((await peer.act(history(space))).state, 'open');
  } finally {
    if (site) await site.close();
    mock.timers.reset();
  }
}

if (import.meta.main && process.argv[2] === '--isolated') {
  const began = performance.now();
  process.umask(0o077);
  try {
    const client = await import('./release/protocol/client.mjs');
    await runRole(client, 'buyer');
    await runRole(client, 'seller');
    await expiry(client);
    report.phase = 'complete';
    report.ok = true;
  } catch (error) {
    // Only fixed categories and driver line numbers may leave the sandbox.
    report.error = ['ERR_ASSERTION', 'INVALID', 'UNAVAILABLE', 'EXPIRED', 'ERR_ACCESS_DENIED',
      'ECONNRESET', 'EPIPE', 'ABORT_ERR', 'ETIMEDOUT',
      'ENOENT', 'ERR_MODULE_NOT_FOUND'].includes(error.code) ? error.code : 'CHECK_FAILED';
    const location = error.stack?.match(/\/(exercise|wire)\.mjs:(\d+):/);
    if (location) report.check = location[1] + '-' + location[2];
    process.exitCode = 1;
  }
  report.elapsedMs = Math.round(performance.now() - began);
  console.log(JSON.stringify(report));
}
