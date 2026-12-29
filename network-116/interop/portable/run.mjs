// Independent package exercise. No service internals or project runtime imports.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checks, keyOf, receipt } from './checks.mjs';
import { packages, site } from './sites.mjs';

const started = performance.now();
const cancel = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => cancel.abort());
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(90_000)]);
const report = {
  ok: false, passed: [], ms: {}, httpOK: 0,
  observations: { active: 0, withdrawn: 0, conflict: 0, expired: 0, missing: 0 },
  neighbors: { cards: 0, pages: 0, waits: 0, unexpected: 0 },
};
let step = 'packages';
const elapsed = start => Math.ceil(performance.now() - start);
const missing = { status: 'missing', record: null };
const active = record => ({ status: 'active', record });
const draft = (id, text, expiresAt = null) => ({ action: 'publish', id, text, keywords: [id], expiresAt });
const publication = (owner, fields, version) => ({
  ...fields, audience: 'public', contact: false, portable: 1, owner, version,
});

async function approve({ kit, publisher, owner }, channel, fields, base) {
  const version = (base?.body.version ?? 0) + 1;
  const preview = await publisher.preview(channel, base ? { ...fields, base } : fields);
  assert.equal(preview.node, channel.node);
  assert.equal(preview.version, version);
  assert.equal(preview.portable, 1);
  if (fields.action === 'publish') {
    assert.equal(preview.audience, 'public');
    assert.equal(preview.contact, false);
    assert.equal(preview.text, fields.text);
  }
  const { status, record } = await publisher.confirm(preview, { approved: true });
  assert.equal(status, fields.action === 'withdraw' ? 'withdrawn' : 'stored');
  assert.deepEqual(kit.portable.verifyPortable(record), fields.action === 'withdraw'
    ? { ...fields, owner, portable: 1, version } : publication(owner, fields, version));
  return record;
}

async function journey(context) {
  const { sites: [a, b, c, d], connect, check, changes, wire, kit, publisher, owner } = context;
  step = 'chain';
  await a.start([b]);
  await b.start([a, c]);
  await c.start([b]);
  await d.start();
  const first = await connect(a, [b]);
  const middle = await connect(b, [a, c]);
  const last = await connect(c, [b]);
  const empty = await connect(d);
  report.passed.push(step);

  const id = 'illustration';
  const key = { owner, id };
  const initial = draft(id, 'Field guide sketches.');
  const edited = draft(id, 'Watercolour field guides.');
  step = 'approval';
  const preview = await publisher.preview(first, initial);
  const denied = await publisher.confirm(preview, { approved: false });
  assert.equal(denied.status, 'cancelled');
  assert.equal(report.assistant.submit, 0);
  await check(first, { body: key }, 'missing');
  report.passed.push(step);

  step = 'two_hops';
  const start = performance.now();
  const original = await approve(context, first, initial);
  await check(middle, original, 'active', [missing]);
  await check(last, original, 'active', [missing]);
  report.ms.twoHops = elapsed(start);
  assert.equal(report.assistant.submit, 1);
  report.passed.push(step);

  step = 'replay';
  const page = await changes(last, 'state');
  assert.deepEqual(page.items, [{ record: original }]);
  assert.deepEqual(await last.submit(original), receipt(original));
  await check(last, original, 'active');
  assert.deepEqual(await changes(last, 'state'), page);
  report.passed.push(step);

  step = 'edit_without_first_site';
  await a.stop();
  await check(middle, original, 'active');
  await check(last, original, 'active');
  assert.deepEqual(await changes(last, 'state'), page);
  const editStart = performance.now();
  const edit = await approve(context, middle, edited, original);
  await check(last, edit, 'active', [active(original)]);
  report.ms.edit = elapsed(editStart);
  await wire(middle, '/v11/submit', original, 'CONFLICT');
  await check(middle, edit, 'active');
  report.passed.push(step);

  step = 'direct_version_two';
  await check(empty, edit, 'missing');
  assert.deepEqual((await changes(empty, 'state')).items, []);
  assert.deepEqual(await empty.submit(edit), receipt(edit));
  await check(empty, edit, 'active');
  report.passed.push(step);

  step = 'withdraw_from_last';
  const withdrawalStart = performance.now();
  const end = await approve(context, last, { action: 'withdraw', id }, edit);
  await check(middle, end, 'withdrawn', [active(edit)]);
  report.ms.withdrawal = elapsed(withdrawalStart);
  await check(last, end, 'withdrawn');
  assert.deepEqual((await changes(middle, 'withdraw')).items, [{ record: end }]);
  report.passed.push(step);

  step = 'stale_copy';
  // Reopen with no inbound updates. Prove the disk really is behind and
  // the informed assistant refuses its content before allowing catch-up.
  await a.start();
  const isolated = await connect(a);
  assert.deepEqual(await wire(isolated, '/v11/read', key), active(original));
  const raw = await wire(isolated, '/v11/search', { terms: [id] });
  assert.deepEqual(raw.records, [original]);
  const newcomer = await kit.api.connectPortable(a.node);
  assert.deepEqual(await newcomer.read(key), active(original));
  const fresh = await newcomer.search({ terms: [id] });
  assert.deepEqual(fresh, raw);
  const informed = await isolated.search({ terms: [id] });
  assert.deepEqual(informed.records, []);
  assert.equal((await isolated.read(key)).record, null);
  report.staleHits = { raw: raw.records.length, fresh: fresh.records.length, informed: informed.records.length };
  await a.stop();
  report.passed.push(step);

  step = 'recovery';
  const restart = performance.now();
  await a.start([b]);
  const restored = await connect(a, [b]);
  await check(restored, end, 'withdrawn', [active(original)]);
  report.ms.recovery = elapsed(restart);
  await check(await kit.api.connectPortable(a.node), end, 'withdrawn');
  await wire(restored, '/v11/submit', original, 'CONFLICT');
  await wire(restored, '/v11/submit', edit, 'CONFLICT');
  for (const channel of [restored, middle, last]) await check(channel, end, 'withdrawn');
  report.passed.push(step);
  return { restored, last, empty };
}

async function adverse({ kit, wire, check, changes }, { restored, last, empty }) {
  const { owner, privateKey } = kit.core.createOwner();
  const sign = fields => kit.portable.signPortable(fields, privateKey);
  const write = async (site, record) => assert.deepEqual(await wire(site, '/v11/submit', record), receipt(record));
  const id = 'botany';
  const one = sign(publication(owner, draft(id, 'Leaves.'), 1));
  const other = kit.core.createOwner();

  step = 'forgery_and_owner_isolation';
  await write(restored, one);
  await check(last, one, 'active', [missing]);
  const separate = kit.portable.signPortable({
    owner: other.owner, id, action: 'withdraw', version: 2, portable: 1,
  }, other.privateKey);
  await wire(restored, '/v11/submit', { ...one, body: { ...one.body, text: 'Altered.' } }, 'INVALID_RECORD');
  await wire(restored, '/v11/submit', { ...one, body: { ...one.body, contact: true } }, 'INVALID_RECORD');
  await wire(restored, '/v11/submit', { ...one, body: { ...one.body, node: restored.node } }, 'INVALID_RECORD');
  await wire(restored, '/v11/submit', { ...separate, body: { ...separate.body, owner } }, 'INVALID_RECORD');
  await write(restored, separate);
  assert.deepEqual(await restored.read(keyOf(separate)), { status: 'withdrawn', record: separate });
  await check(restored, one, 'active');
  report.passed.push(step);

  step = 'conflict_across_hops';
  const fork = sign({ ...one.body, text: 'Flowers.' });
  // Two willing carriers can each hold just one branch. An informed reader
  // must suppress both even before the services exchange conflict evidence.
  await write(empty, fork);
  assert.deepEqual(await wire(empty, '/v11/read', keyOf(fork)), active(fork));
  assert.deepEqual((await empty.search({ terms: [id] })).records, []);
  assert.deepEqual(await wire(last, '/v11/read', keyOf(one)), active(one));
  assert.deepEqual((await last.search({ terms: [id] })).records, []);
  await wire(restored, '/v11/submit', fork, 'CONFLICT');
  await check(restored, one, 'conflict');
  await check(last, one, 'conflict', [active(one)]);
  const heads = (await changes(last, 'state')).items.find(item => item.conflict)?.conflict;
  assert.deepEqual(heads?.map(head => head.signature).sort(), [one.signature, fork.signature].sort());
  const resolution = sign({ ...one.body, version: 2, text: 'Leaves and flowers.' });
  await write(last, resolution);
  await check(restored, resolution, 'active', [{ status: 'conflict', record: null }]);
  assert.deepEqual((await empty.search({ terms: [id] })).records, []);
  report.passed.push(step);

  step = 'withdrawal_first';
  const ended = sign({ owner, id: 'tides', action: 'withdraw', version: 2, portable: 1 });
  const later = sign(publication(owner, draft('tides', 'Coastal charts.'), 9));
  await write(empty, ended);
  const tip = await changes(empty, 'withdraw');
  await write(empty, ended);
  assert.deepEqual(await changes(empty, 'withdraw'), tip);
  await wire(empty, '/v11/submit', later, 'CONFLICT');
  await check(empty, ended, 'withdrawn');
  await write(restored, later);
  await write(restored, ended);
  await check(restored, ended, 'withdrawn');
  report.passed.push(step);
}

async function compatibility(context, { empty }) {
  const { kit, host, owner, wire, check, changes, connect, sites: [a, b, , d] } = context;
  step = 'legacy_domains';
  const { portable, ...body } = publication(owner, draft('poetry', 'Public readings.'), 1);
  const legacy = host.sign(body);
  const paired = host.sign({ ...body, pair: kit.core.pairId(a.node, b.node) });
  const query = { terms: body.keywords };
  const legacyPage = { scope: 'local', records: [legacy], cursor: null };
  assert.deepEqual(await wire(empty, '/v1/submit', legacy), { scope: 'local', ...receipt(legacy) });
  await check(empty, legacy, 'missing');
  for (const invalid of [legacy, paired, { ...legacy, body: { ...body, portable } }]) {
    await wire(empty, '/v11/submit', invalid, 'INVALID_RECORD');
  }
  const fields = { ...draft('verse', body.text), keywords: body.keywords };
  const reissue = await approve(context, empty, fields);
  await wire(empty, '/v1/submit', reissue, 'INVALID_RECORD');
  await check(empty, reissue, 'active');
  assert.deepEqual(await wire(empty, '/v1/search', query), legacyPage);
  assert.deepEqual(await wire(empty, '/v6/search', query), { scope: 'local', records: [], cursor: null });
  for (const lane of ['state', 'withdraw']) {
    const mesh = await wire(empty, '/v6/changes', { lane, after: 0, limit: 1 });
    assert.deepEqual(mesh.items, []);
    assert.equal(mesh.next, 0);
  }
  report.passed.push(step);

  step = 'expiry';
  const dated = host.signPortable(publication(owner, draft('almanac', 'Seasonal charts.', Date.now() + 1500), 1));
  assert.deepEqual(await empty.submit(dated), receipt(dated));
  await check(empty, dated, 'active');
  await sleep(Math.max(1, dated.body.expiresAt - Date.now() + 10), null, { signal });
  await check(empty, dated, 'expired');
  const expired = (await changes(empty, 'state')).items.find(item => item.expired);
  assert.deepEqual(expired, { expired: kit.portable.portableHead(dated) });
  report.passed.push(step);

  step = 'disabled';
  await d.stop();
  await d.start([], false);
  for (const [path, input] of [
    ['info'], ['read', keyOf(reissue)], ['submit', reissue], ['search', query],
    ['changes', { lane: 'state', after: 0, limit: 1 }],
  ]) await wire(d, '/v11/' + path, input, 'UNSUPPORTED');
  await assert.rejects(kit.api.connectPortable(d.node), { code: 'UNSUPPORTED' });
  assert.deepEqual(await wire(d, '/v1/search', query), legacyPage);
  await d.stop();
  await d.start();
  const reopened = await connect(d);
  await check(reopened, dated, 'expired');
  await check(reopened, reissue, 'active');
  report.passed.push(step);
}

async function run() {
  process.umask(0o077);
  assert.equal(process.versions.node.split('.')[0], '24');
  const kit = await packages(report);
  step = 'setup';
  using area = mkdtempDisposableSync('/tmp/ew116-portable-');
  const root = realpathSync(area.path);
  await using stack = new AsyncDisposableStack();
  const sites = [];
  for (const name of ['a', 'b', 'c', 'isolated']) {
    sites.push(await site(stack, root, name, kit.server, signal, report.neighbors));
  }
  const host = kit.api.openHost({ path: join(root, 'owner.db'), create: true });
  stack.defer(() => host.close());
  const publisher = kit.api.createPortablePublisher({ host });
  const context = {
    kit, sites, host, publisher, owner: host.ensureOwner(),
    ...checks(stack, sites, kit, report, signal),
  };
  const channels = await journey(context);
  await adverse(context, channels);
  await compatibility(context, channels);
  step = 'shutdown';
}

try {
  await run();
  step = 'traffic';
  signal.throwIfAborted();
  assert.equal(report.neighbors.unexpected, 0);
  assert.ok(report.neighbors.cards && report.neighbors.pages && report.neighbors.waits);
  assert.equal(report.assistant.unexpected, 0);
  assert.ok(report.assistant.info && report.assistant.read && report.assistant.search && report.assistant.submit);
  report.ok = true;
} catch (error) {
  const known = ['CAPACITY', 'UNAVAILABLE', 'INVALID_RECORD', 'INVALID_INPUT', 'CONFLICT', 'UNSUPPORTED',
    'ERR_ASSERTION', 'ECONNREFUSED', 'ECONNRESET', 'ABORT_ERR', 'LAG'];
  const category = known.includes(error?.code) ? error.code : 'failed';
  report.failed = { step, category: signal.aborted ? 'interrupted' : category };
  process.exitCode = 1;
}
report.ms.total = elapsed(started);
console.log(JSON.stringify(report));
