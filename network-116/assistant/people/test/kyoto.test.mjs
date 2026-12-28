// Development-only integration with freshly opened in-memory directories.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createOwner, signPost } from '../../../core/index.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { connect } from '../../connection/index.mjs';
import { createPeopleFinder } from '../index.mjs';

async function open(t, path) {
  const directory = openDirectory({ path: ':memory:' });
  const gateway = createGateway({ directory });
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
    directory.close();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const entry = 'http://127.0.0.1:' + gateway.address().port + path;
  const local = await connect(entry);

  async function publish(person, id, text, keywords = [], version = 1) {
    const { owner, privateKey } = person;
    const record = signPost({
      action: 'publish', owner, id, version, text, keywords, contact: false,
      audience: 'public', expiresAt: null,
    }, privateKey);
    const result = await local.submit(record);
    assert.equal(result.status, 'stored');
    return record;
  }
  return { local, publish };
}

test('Kyoto via MCP: separate translation and experience, merge by address, follow only the needed page', async t => {
  const { local, publish } = await open(t, '/mcp');
  const translator = createOwner();
  const host = createOwner();
  const split = createOwner();
  const ad = createOwner();
  const directPost = await publish(translator, 'offer-a', '民宿入住指南，可中译日。');
  const japanese = await publish(translator, 'offer-b', '民泊の宿泊案内を中国語から日本語に翻訳します。');
  const profile = await publish(translator, 'background', '大阪で民泊運営。日中バイリンガル。');
  const kyoto = await publish(host, 'profile', '曾在京都经营民宿五年，中日双语', ['民泊運営']);
  await publish(split, 'one', '经营民宿，写过入住指南');
  await publish(split, 'two', '中日双语，承接中译日');
  const keywordOnly = await publish(ad, 'notice', '请查看介绍', ['民宿', '入住指南', '中译日', '中译日服务']);

  const { find } = createPeopleFinder({ local });
  const direct = { must: [['民宿', '民泊'], ['中译日', '中国語から日本語'], ['入住指南', '宿泊案内']], limit: 1 };
  const background = { must: [['经营民宿', '民宿经营', '民泊運営'], ['中日双语', '日中バイリンガル']] };
  const [translation, experience] = await Promise.all([find(direct), find(background)]);
  assert.notEqual(translation.requestId, experience.requestId);
  assert.equal(translation.status, 'partial');
  assert.equal(translation.incomplete, false);
  assert.deepEqual(translation.records, [directPost]);
  assert.equal(translation.evidence[0].rank, 3);
  assert.equal(experience.status, 'found');
  assert.deepEqual(new Set(experience.records), new Set([profile, kyoto]));
  const byOwner = new Map();
  for (const [direction, result] of [['translation', translation], ['experience', experience]]) {
    for (const [index, record] of result.records.entries()) {
      const { owner } = record.body;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push({ direction, record, evidence: result.evidence[index] });
    }
  }
  assert.equal(byOwner.size, 2);
  assert.deepEqual(byOwner.get(translator.owner).map(hit => hit.direction), ['translation', 'experience']);
  assert.deepEqual(byOwner.get(host.owner).map(hit => hit.direction), ['experience']);
  assert.equal(byOwner.has(split.owner), false);
  assert.equal(byOwner.get(host.owner)[0].evidence.mustKeywords.length, 1);

  const { cursor, requestId } = translation;
  const next = await find({ ...direct, requestId, cursor });
  assert.equal(next.status, 'found');
  assert.deepEqual(next.records, [keywordOnly]);
  assert.deepEqual(next.evidence[0], {
    rank: 0, mustText: [], mustKeywords: [0, 1, 2], preferText: [], preferKeywords: [],
  });
  const expanded = await find({ ...direct, owner: translator.owner, limit: 5 });
  assert.equal(expanded.status, 'found');
  assert.deepEqual(expanded.records, [directPost, japanese]);
  assert.notEqual(expanded.requestId, requestId);
});

test('A to G via SKILL: preferred A plus two rotated addresses, retry and next page do not advance', async t => {
  const { local, publish } = await open(t, '/agent/v1/SKILL.md');
  const best = await publish(createOwner(), 'A', '做过民宿入住指南中译日');
  for (const id of 'BCDEFG') await publish(createOwner(), id, '旅游资料中译日');
  const { find } = createPeopleFinder({ local });
  const terms = { must: [['中译日']], prefer: [['民宿入住指南']], limit: 3 };
  const first = await find(terms);
  assert.equal(first.status, 'partial');
  const { requestId, cursor } = first;
  const secondPage = await find({ ...terms, requestId, cursor });
  assert.deepEqual(await find({ ...terms, requestId }), first);
  const results = [first, await find(terms), await find(terms)];
  const others = [];
  for (const result of results) {
    assert.deepEqual(result.records[0], best);
    assert.deepEqual(result.evidence.map(hit => hit.rank), [10, 1, 1]);
    others.push(...result.records.slice(1).map(hit => hit.body.id));
  }
  assert.deepEqual(others.slice().sort(), [...'BCDEFG']);
  assert.deepEqual(secondPage.records.map(hit => hit.body.id), others.slice(2, 5));
  const crossed = await find({ ...terms, requestId: results[1].requestId, cursor });
  assert.equal(crossed.status, 'unavailable');
  assert.equal(crossed.code, 'INVALID_INPUT');
  assert.equal(crossed.requestId, results[1].requestId);
});

test('HTTP retry after a lost response preserves the page and skips revised or withdrawn originals', async t => {
  const { local, publish } = await open(t, '/');
  const people = new Map();
  for (const id of 'ABCDE') {
    const person = createOwner();
    people.set(id, person);
    await publish(person, id, '民宿');
  }
  const query = { must: [['民宿']], limit: 2 };
  let lost;
  const finder = createPeopleFinder({ local: {
    ...local,
    async search(input) {
      const result = await local.search(input);
      if (lost) return result;
      lost = result;
      throw new Error('response lost');
    },
  } });
  const initial = await finder.find(query);
  assert.equal(initial.status, 'unavailable');
  const retry = { ...query, requestId: initial.requestId };
  const first = await finder.find(retry);
  assert.deepEqual(first.records, lost.records);
  const next = await finder.find({ ...retry, cursor: first.cursor });
  const [one, two] = first.records.map(hit => hit.body);
  await local.submit(signPost({
    action: 'withdraw', id: one.id, owner: one.owner, version: 2,
  }, people.get(one.id).privateKey));
  await publish(people.get(two.id), two.id, '民宿新版', [], 2);
  const replacement = await finder.find(retry);
  assert.equal(replacement.records.length, 1);
  const assigned = [...first.records, ...next.records, ...replacement.records];
  assert.equal(new Set(assigned.map(hit => hit.body.owner)).size, 5);
  assert.ok(assigned.every(hit => hit.body.version === 1));
});
