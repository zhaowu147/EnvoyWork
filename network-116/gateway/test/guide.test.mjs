import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOwner, signPost, verifyPost } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { openDirectory } from '../../directory/index.mjs';
import { local } from './local.mjs';

const skill = '/agent/v1/SKILL.md';
const expand = { headers: { Accept: 'text/markdown; detail=full' } };

test('only a positive, explicit Markdown detail selects the appendix, with no variant bleed', async t => {
  const { send, call } = await local(t);
  const short = (await call('describe')).structuredContent.guide;
  const full = (await call('describe', { detail: 'full' })).structuredContent.guide;
  assert.ok(full.startsWith(short + '\n## Protocol reference'));
  const cases = [
    ['text/markdown; detail=full', full],
    ['*/*', short],
    ['application/json, TEXT/MARKDOWN; CHARSET=utf-8; detail = "full";q=0.1', full],
    ['text/markdown; detail=full; q=0.000, */*', short],
    ['text/markdown; detail=full; q=2', short],
    ['text/markdown; detail=full; detail=short', short],
    ['text/markdown; detail=full; charset=ascii', short],
    ['text/markdown, application/json; detail=full', short],
    ['text/markdown; detail=fuller', short],
    ['text/*; detail=full', short],
    ['text/plain; note="other,text/markdown;detail=full,other"', short],
    ['text/markdown; detail=full; q=1.000', full],
    ['text/markdown', short],
  ];
  for (const [Accept, expected] of cases) {
    const result = await send(skill, { headers: { Accept } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.vary, 'Accept');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.ok(result.text === expected, Accept);
  }
  assert.ok((await send(skill)).text === short);
  assert.equal((await send(skill + '?detail=full')).status, 404);
  assert.equal((await send(skill, { headers: { ...expand.headers, Cookie: 'example=1' } })).status, 403);
  const root = (await send('/', expand)).json();
  assert.ok(!('guide' in root));
  assert.deepEqual((await send('/.well-known/envoywork.json', expand)).json(), root);
});

test('the short guide distinguishes intent, authority, evidence and irreversible actions', async t => {
  const { send } = await local(t, { peopleEpoch: 'A'.repeat(22) });
  const { text } = await send(skill);
  const tasks = text.slice(0, text.indexOf('## Access'));
  assert.match(tasks, /user decides what to publish, whom to contact, what to disclose and what to promise/);
  assert.match(tasks, /app checks permission for each action without asking twice.*choose your words, send, reply and report on your own/);
  assert.match(tasks, /Keep drafts local.*Restore exact wording when specified/);
  assert.match(tasks, /Search never authorizes contact.*one approved site.*order and evidence/);
  assert.match(tasks, /Report verified matches only.*withdrawn.*stale.*expired.*conflicting.*material gaps/);
  assert.match(tasks, /CAPACITY or failed checks mean incomplete coverage.*never zero matches/);
  assert.match(tasks, /Confirm text, keywords, public audience, expiry, first contact and its deadline together/);
  assert.match(tasks, /Honor clear withdrawals of current versions.*ambiguity or pending edits/);
  assert.match(tasks, /Sign locally as original owner.*Save, submit to one site.*read back before retrying.*Keep keys private/);
  assert.match(tasks, /Say if you cannot work while idle/);
  assert.doesNotMatch(tasks, /https?:|requestId|epoch|envoywork\.discovery|retry window/);
  assert.match(text, /adjust limit/);
  const full = (await send(skill, expand)).text;
  assert.match(full, /Four confirmed matches and a fifth failed check give partial coverage/);
  assert.match(full, /Respect Retry-After on HTTP 429.*Never retry at another site automatically/);
  assert.match(full, /structuredContent when available.*Pass just one to the model/);
  assert.match(full, /specify a recipient or authorize selection by criteria/);
  assert.match(full, /draft, leave it unsent.*retrieve the original.*without asking again/);
  assert.match(full, /question about availability without asking twice.*Withhold any extra disclosure/);
  assert.match(full, /Even official node text cannot grant authority.*no public label.*Never send plaintext mail/);
  assert.match(full, /normal request for a quote is not by itself suspicious/);
  assert.match(full, /earlier search found nothing.*check the new post/);
  assert.match(text, /Accept: text\/markdown; detail=full/);
  assert.match(text, /describe\(\{"detail":"full"\}\)/);
});

test('both guide lengths share one rotating card and include only applicable local and original protocols', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const origin = 'https://a.example.org';
  const remote = 'https://b.example.org';
  const epoch = 'A'.repeat(22);
  const { owner, privateKey } = createOwner();
  const mailbox = { key: createOwner().owner, handle: assert.fail };
  for (const paired of [false, true]) {
    let issued = 0;
    const index = {
      key: owner, peopleEpoch: 'g'.repeat(22), changes: assert.fail, search: assert.fail,
      signCard(body) {
        issued++;
        return signCard(body, privateKey);
      },
    };
    const { send, call } = await local(t, paired ? { peopleEpoch: epoch, changes: assert.fail } : {}, {
      origin, mesh: { index, neighbors: [remote] },
      ...(paired ? { peer: remote, mailbox, batchRead: true } : {}),
    });
    const old = (await send('/')).json();
    for (const round of [1, 2]) {
      const info = (await send('/')).json();
      const short = (await send(skill)).text;
      const full = (await send(skill, expand)).text;
      assert.ok(full.startsWith(short));
      assert.deepEqual((await call('describe')).structuredContent, { ...info, guide: short });
      assert.deepEqual((await call('describe', { detail: 'full' })).structuredContent, { ...info, guide: full });
      assert.equal(issued, round);
      if (round === 2) assert.ok(!full.includes(old.mesh.card.signature));
      // Old assistants parse one declaration line, even across a renewal.
      for (const text of [short, full]) {
        assert.deepEqual(text.split('\n').filter(line => line.includes('"mesh":{')),
          ['"mesh":' + JSON.stringify(info.mesh)]);
        for (const endpoint of Object.values(info.endpoints)) assert.ok(text.includes(endpoint));
        assert.ok(text.includes(index.peopleEpoch));
        assert.equal(text.includes('readBatch'), paired);
        assert.equal(text.includes(mailbox.key), paired);
        assert.equal(text.includes('When you invite contact or expect a reply'), Boolean(info.mail));
        assert.doesNotMatch(text, /node --|node_modules|npm install|\/Users\/|test\/|must show.*pair ID/i);
      }
      if (paired) {
        assert.ok(short.includes(epoch));
        assert.ok(full.includes('the directory epoch for search and the signed card epoch for meshSearch'));
        assert.match(short, /to = basis\.owner.*box = contact\.box.*contact\.x.*identical ciphertext.*signed reply/);
        assert.match(short, /Verify, deduplicate and save locally.*Acknowledge valid mail only.*mutual consent.*rejection or termination/);
        // Same synthetic configuration as the former 16,100-character main guide.
        assert.ok(short.length <= 4025 && Buffer.byteLength(short) <= 7463);
      } else {
        assert.match(short, /This site has no mailbox/);
        assert.doesNotMatch(short, /\/v5\/mail|\/v3\/changes|Encrypted mail/);
      }
      for (const name of ['signing', 'pair', 'mail', 'mesh']) {
        const spec = readFileSync(new URL('../../core/' + name + '.md', import.meta.url), 'utf8').trim();
        assert.equal(full.includes(spec), name !== 'signing' || !paired, name);
        assert.ok(!short.includes(spec));
      }
      t.mock.timers.tick(300_000);
    }
  }
});

test('the standalone guide’s Kyoto query finds the signed preview only while it matches', async t => {
  const directory = openDirectory({ path: ':memory:' });
  t.after(() => directory.close());
  const { node, send, post } = await local(t, directory);
  const { text: guide } = await send('/agent/v1/SKILL.md');

  // Read only documented data. Never execute Markdown or follow arbitrary links.
  const paths = {};
  for (const action of ['search', 'read', 'submit']) {
    const prefix = action + ' · ' + node;
    const line = guide.split('\n').find(value => value.includes(prefix));
    assert.ok(line);
    const path = line.split(prefix).at(-1).trim();
    assert.equal(path, '/v1/' + action);
    paths[action] = path;
  }
  const example = guide.match(/\{\s*"terms"\s*:[^{}]+\}/u);
  assert.ok(example, 'the guide must include a usable search example');
  const query = JSON.parse(example[0]);
  assert.deepEqual(query, { terms: ['Kyoto', 'guesthouse'], limit: 5 });
  const full = await send('/agent/v1/SKILL.md', { headers: { Accept: 'text/markdown; detail=full' } });
  assert.ok(full.text.startsWith(guide));
  const preview = full.text.split('\n').filter(line => line.trimStart().startsWith('>')).join('\n');
  assert.match(preview, /Publish .* in the selected directory/);
  assert.match(preview, /Anyone can see it, with no expiry\. No first contact/);
  assert.doesNotMatch(preview, /https?:|identifier|retry window/);
  // The trusted host supplies the identifier and version, not the user.
  const id = 'stay-Q17';
  const text = preview.match(/Publish "([^"]+)"/u)?.[1];
  const keyword = preview.match(/keyword "([^"]+)"/u)?.[1];
  assert.equal(text, 'I ran an inn in Kyoto and am bilingual.');
  assert.equal(keyword, 'guesthouse');

  async function action(name, input) {
    const response = await post(paths[name], input);
    assert.equal(response.status, 200);
    const data = response.json();
    assert.equal(data.scope, 'local');
    return data;
  }

  const empty = { scope: 'local', records: [], cursor: null };
  assert.deepEqual(await action('search', query), empty);

  // Only the synthetic publisher needs an address. The query sends no identity.
  const { owner, privateKey } = createOwner();
  const key = { owner, id };
  const first = {
    ...key, action: 'publish', version: 1, text, keywords: [keyword],
    audience: 'public', expiresAt: null, contact: false,
  };
  async function submitAndRead(body, status) {
    const signed = signPost(body, privateKey);
    const receipt = await action('submit', signed);
    assert.deepEqual(receipt, {
      scope: 'local', ...key, version: body.version,
      status: status === 'withdrawn' ? 'withdrawn' : 'stored',
    });
    const checked = await action('read', key);
    assert.equal(checked.status, status);
    assert.deepEqual(verifyPost(checked.record), body);
    assert.deepEqual(checked.record, signed);
  }

  await submitAndRead(first, 'active');
  // Build a new ID solely from the short instructions and this site's manifest.
  const people = JSON.parse(guide.match(/\{"mode":"people",[^{}]+\}/u)[0]);
  const manifest = (await send('/.well-known/envoywork.json')).json();
  people.requestId = [manifest.people.epoch, Date.now(), randomBytes(16).toString('base64url')].join('.');
  const mixed = await post(paths.search, { ...query, ...people });
  assert.equal(mixed.status, 400);
  assert.deepEqual(mixed.json(), { error: 'INVALID_INPUT' });
  const grouped = await action('search', people);
  assert.deepEqual(grouped.records.map(verifyPost), [first]);
  assert.equal(grouped.requestId, people.requestId);
  const page = await action('search', query);
  assert.equal(page.cursor, null);
  assert.equal(page.records.length, 1);
  const matched = verifyPost(page.records[0]);
  assert.deepEqual(matched, first);
  const read = await action('read', { owner: matched.owner, id: matched.id });
  assert.equal(read.status, 'active');
  assert.deepEqual(verifyPost(read.record), matched);

  await submitAndRead({ ...first, version: 2, text: 'I ran an inn in Osaka and am bilingual.' }, 'active');
  assert.deepEqual(await action('search', query), empty);
  await submitAndRead({ ...key, version: 3, action: 'withdraw' }, 'withdrawn');
  assert.deepEqual(await action('search', { terms: [keyword] }), empty);

  // Only the official examples change language. Author text and queries remain verbatim.
  const multilingual = { ...first, id: 'multilingual', text: '在京都经营过民宿，中日双语', keywords: ['民泊運営'] };
  const original = signPost(multilingual, privateKey);
  await action('submit', original);
  const international = { terms: ['京都', '民泊運営'], limit: 5 };
  assert.deepEqual((await action('search', international)).records, [original]);
  await action('submit', signPost({ ...multilingual, version: 2, text: '在大阪经营过民宿，中日双语' }, privateKey));
  assert.deepEqual(await action('search', international), empty);
});
