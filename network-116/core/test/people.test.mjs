import assert from 'node:assert/strict';
import test from 'node:test';
import { newPeopleRequest, parsePeople, peopleMatch, peopleSchema } from '../people.mjs';

const invalid = { code: 'INVALID_INPUT', message: 'INVALID_INPUT' };
const epoch = Buffer.alloc(16, 1).toString('base64url');
const nonce = Buffer.alloc(16, 2).toString('base64url');
const requestId = epoch + '.1000000000000.' + nonce;
const owner = 'ew1:' + Buffer.alloc(32, 1).toString('base64url');
const other = 'ew1:' + Buffer.alloc(32, 2).toString('base64url');

function request(overrides = {}) {
  return { mode: 'people', requestId, must: [['民宿']], ...overrides };
}

function post(text, keywords = [], address = owner) {
  return {
    action: 'publish', id: 'p', owner: address, version: 1, audience: 'public',
    expiresAt: null, contact: false, text, keywords,
  };
}

test('new identifiers bind the supplied epoch, a 13-digit clock and fresh 16-byte randomness', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const ids = new Set();
  for (let i = 0; i < 64; i++) {
    const id = newPeopleRequest(epoch);
    const parts = id.split('.');
    assert.equal(parts.length, 3);
    assert.equal(parts[0], epoch);
    assert.equal(parts[1], '1800000000000');
    const bytes = Buffer.from(parts[2], 'base64url');
    assert.equal(bytes.length, 16);
    assert.equal(bytes.toString('base64url'), parts[2]);
    assert.equal(parsePeople(request({ requestId: id })).requestId, id);
    ids.add(id);
  }
  assert.equal(ids.size, 64);
  for (const bad of [null, true, {}, 1, epoch + '=', epoch + '\n', epoch.slice(1), epoch.slice(0, -1) + 'B']) {
    assert.throws(() => newPeopleRequest(bad), invalid);
  }
});

test('parsing checks format only, leaving clock and epoch decisions to the directory', () => {
  for (const id of [requestId, nonce + '.9999999999999.' + epoch]) {
    assert.equal(parsePeople(request({ requestId: id })).requestId, id);
  }
  for (const bad of [
    null, 0, false, {}, epoch, requestId + '=', requestId + '\n', requestId.replace('.', '-'),
    requestId.replace('1000000000000', '100000000000'), requestId.replace('1000000000000', '00000000000000'),
    requestId.replace(epoch, epoch.slice(0, -1) + 'B'), requestId.slice(0, -1) + 'B',
    requestId.replace('1000000000000', '100000000000x'),
  ]) assert.throws(() => parsePeople(request({ requestId: bad })), invalid);
});

test('closed JSON schema describes only people search and a directory default of twenty', () => {
  const schema = JSON.parse(JSON.stringify(peopleSchema));
  assert.deepEqual(schema, peopleSchema);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['mode', 'requestId', 'must']);
  const props = schema.properties;
  assert.equal(props.mode.const, 'people');
  assert.equal(props.limit.default, 20);
  assert.equal(props.must.minItems, 1);
  assert.equal(props.prefer.minItems, 0);
  assert.equal(props.must.maxItems, 8);
  assert.equal(props.must.items.maxItems, 4);
  assert.equal(props.must.items.items.maxLength, 96);
  assert.match(requestId, new RegExp(props.requestId.pattern));
  assert.match(owner, new RegExp(props.owner.pattern));
  assert.doesNotMatch('c\u009f', new RegExp(props.cursor.pattern));
  assert.throws(() => { peopleSchema.properties.must.minItems = 0; }, TypeError);
  assert.deepEqual(parsePeople(request()), {
    mode: 'people', requestId, must: [['民宿']], prefer: [], limit: 20, cursor: null, owner: null,
  });
});

test('reject mixed modes, unknown fields, null optionals, accessors and irregular arrays', () => {
  const getter = { enumerable: true, get() { assert.fail('input getter was executed'); } };
  const cases = [
    null, undefined, false, [], 'people', { terms: ['民宿'] },
    request({ terms: ['民宿'] }), request({ mode: 'post' }), request({ query: 'secret' }),
    request({ [Symbol('hidden')]: true }), Object.defineProperty(request(), 'private', { value: 1 }),
    Object.assign(Object.create({ inherited: 1 }), request()), new Proxy(request(), {}),
    Object.defineProperty(request(), 'must', getter), request({ must: new Array(1) }),
    request({ prefer: [new Array(1)] }), request({ must: [Object.defineProperty(['x'], '0', getter)] }),
    request({ must: Object.assign([['x']], { extra: true }) }), request({ prefer: new Proxy([], {}) }),
  ];
  for (const key of ['mode', 'must', 'requestId']) {
    const input = request();
    delete input[key];
    cases.push(input);
  }
  for (const key of ['limit', 'cursor', 'owner', 'prefer']) {
    for (const value of [undefined, null]) cases.push(request({ [key]: value }));
  }
  for (const input of cases) assert.throws(() => parsePeople(input), invalid);
  assert.deepEqual(parsePeople(Object.assign(Object.create(null), request())), parsePeople(request()));
});

test('owner, opaque Unicode cursor and page length have independent strict bounds', () => {
  for (const limit of [1, 20]) {
    const cursor = '🚃'.repeat(256);
    const parsed = parsePeople(request({ limit, owner, cursor }));
    assert.equal(parsed.owner, owner);
    assert.equal(parsed.cursor, cursor);
    assert.equal(parsed.limit, limit);
  }
  for (const cursor of ['', true, 1, [], '\ud800', 'x\n', 'x\u007f', 'x\u0080', 'x'.repeat(257), '🚃'.repeat(257)]) {
    assert.throws(() => parsePeople(request({ cursor })), invalid);
  }
  for (const limit of [0, 21, -1, '5', true, NaN, 3.5, Infinity]) {
    assert.throws(() => parsePeople(request({ limit })), invalid);
  }
  for (const value of ['', 1, owner.slice(0, -1) + 'B', owner.replace('ew1:', 'ewa1:')]) {
    assert.throws(() => parsePeople(request({ owner: value })), invalid);
  }
});

test('limits apply before removing duplicates or trimming, including multi-byte characters', () => {
  for (const raw of ['京'.repeat(32), '🚃'.repeat(24), 'a'.repeat(96)]) {
    assert.deepEqual(parsePeople(request({ must: [[raw]] })).must, [[raw]]);
    assert.throws(() => parsePeople(request({ must: [[raw + ' ']] })), invalid);
  }
  for (const raw of ['', ' \t\u3000', '\udfff', 'x\0y', 1, {}, null, [], false]) {
    assert.throws(() => parsePeople(request({ prefer: [[raw]] })), invalid);
  }
  for (const groups of [{}, false, 'one', ['a'], [[]], [Array(5).fill('x')], Array(9).fill(['x'])]) {
    for (const key of ['must', 'prefer']) assert.throws(() => parsePeople(request({ [key]: groups })), invalid);
  }
  assert.throws(() => parsePeople(request({ must: [] })), invalid);
  const largest = prefix => Array.from({ length: 8 }, (_, i) =>
    Array.from({ length: 4 }, (_, j) => prefix + i + j));
  const parsed = parsePeople(request({ must: largest('a'), prefer: largest('b') }));
  assert.deepEqual(parsed.must, largest('a'));
  assert.deepEqual(parsed.prefer, largest('b'));
});

test('normalization can expand a valid wire term beyond the input byte limit', () => {
  const original = 'İ'.repeat(48);
  const query = parsePeople(request({ must: [[original]] }));
  assert.equal(Buffer.byteLength(original), 96);
  assert.equal(Buffer.byteLength(query.must[0][0]), 144);
  assert.equal(peopleMatch(post(original), query).rank, 1);
});

test('normalize then deduplicate equivalent groups, forbid partial overlaps in any position', () => {
  const input = request({
    must: [['民泊', ' 民宿 ', '民宿'], [' É '], ['E\u0301', 'é'], ['民宿', '民泊']],
    prefer: [[' e\u0301 '], ['x', 'Z'], ['z', 'X'], ['民宿', '民泊']],
  });
  const original = structuredClone(input);
  const query = parsePeople(input);
  assert.deepEqual(input, original);
  assert.deepEqual(query.must, [['é'], ['民宿', '民泊']]);
  assert.deepEqual(query.prefer, [['x', 'z']]);
  input.must[0].push('new');
  assert.deepEqual(query.must, [['é'], ['民宿', '民泊']]);
  const common = [['É'], [' e\u0301 ', 'x']];
  for (const change of [
    { must: common }, { prefer: common }, { must: [common[0]], prefer: [common[1]] },
    { must: [['x', 'y'], ['z', 'Y']] }, { prefer: [['民宿', '民泊']] },
  ]) assert.throws(() => parsePeople(request(change)), invalid);
});

test('term order uses UTF-16 code units while group order uses serialized arrays, not locale or joins', () => {
  const input = request({
    must: [['a'], ['a,b'], ['b,c'], ['Z', '"'], ['!'], ['\ue000', '🚃']],
    prefer: [['\uE001'], ['🍵'], ['x', 'y'], ['x,y']],
  });
  const parsed = parsePeople(input);
  assert.deepEqual(parsed.must, [['!'], ['"', 'z'], ['a'], ['a,b'], ['b,c'], ['🚃', '\ue000']]);
  assert.deepEqual(parsed.prefer, [['x', 'y'], ['x,y'], ['🍵'], ['\uE001']]);
  for (const key of ['must', 'prefer']) input[key] = input[key].toReversed().map(words => words.toReversed());
  assert.deepEqual(parsePeople(input), parsed);
});

test('Kyoto example reports distinct evidence for body and author keywords', () => {
  const query = parsePeople(request({ must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']] }));
  const body = post('在京都经营过民宿，中日双语', ['民泊運営', '入住指南']);
  const before = structuredClone(body);
  assert.deepEqual(peopleMatch(body, query), {
    rank: 2, mustText: [0, 1], mustKeywords: [1], preferText: [], preferKeywords: [0],
  });
  assert.deepEqual(body, before);
  assert.equal(peopleMatch({ ...body, text: body.text + ' 入住指南' }, query).rank, 11);
  assert.equal(peopleMatch(post('在京都经营过民宿'), query), null);
  assert.equal(peopleMatch(post('中日双语'), query), null);
  assert.equal(peopleMatch(post('中日双语民', ['宿']), query), null);
  assert.equal(peopleMatch(post('中日双语', ['民', '宿']), query), null);
  assert.throws(() => peopleMatch({ action: 'withdraw', owner, id: 'p', version: 2 }, query), invalid);
  assert.throws(() => peopleMatch(body, null), invalid);
});

test('matching is literal and normalizes both sides, without synthesizing capabilities or years', () => {
  const q = parsePeople(request({ must: [[' CAFÉ ', '咖啡']], prefer: [['a.b']] }));
  assert.deepEqual(peopleMatch(post('CAFE\u0301 Axb', ['a.b', '咖啡']), q), {
    rank: 1, mustText: [0], mustKeywords: [0], preferText: [], preferKeywords: [0],
  });
  const translated = parsePeople(request({ must: [['中译日']] }));
  assert.equal(peopleMatch(post('中日双语'), translated), null);
  for (const text of ['中译日', '从业三年中译日', '从业十年中译日', '中译日'.repeat(200)]) {
    assert.deepEqual(peopleMatch(post(text), translated), {
      rank: 1, mustText: [0], mustKeywords: [], preferText: [], preferKeywords: [],
    });
  }
});

test('owner filtering, keyword-only hits and repetition produce no unrequested promotion', () => {
  const q = parsePeople(request({ owner, must: [['A'], ['b']], prefer: [['C'], ['D']] }));
  const ad = post('其他', ['a', 'a', 'a', 'b', 'C', 'd', 'd']);
  assert.equal(peopleMatch({ ...ad, owner: other }, q), null);
  assert.deepEqual(peopleMatch(ad, q), {
    rank: 0, mustText: [], mustKeywords: [0, 1], preferText: [], preferKeywords: [0, 1],
  });
  assert.deepEqual(peopleMatch({ ...ad, text: 'aaa ccc' }, q), {
    rank: 10, mustText: [0], mustKeywords: [0, 1], preferText: [0], preferKeywords: [0, 1],
  });
});

test('A to G all tie until the requester prefers guesthouse guide experience in the text', () => {
  const must = [['中译日']];
  const general = parsePeople(request({ must }));
  const specific = parsePeople(request({ must, prefer: [['民宿入住指南']] }));
  const bodies = Array.from('ABCDEFG', (name, i) => {
    const address = 'ew1:' + Buffer.alloc(32, i + 1).toString('base64url');
    const text = name === 'A' ? '做过民宿入住指南中译日' : '提供旅游资料中译日';
    return post(text, ['民宿入住指南'.repeat(2)], address);
  });
  assert.deepEqual(bodies.map(body => peopleMatch(body, general).rank), [1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(bodies.map(body => peopleMatch(body, specific).rank), [10, 1, 1, 1, 1, 1, 1]);
});

test('all 81 ranks are ordered by preferred groups in text and then required groups in text', () => {
  const terms = prefix => Array.from({ length: 8 }, (_, i) => prefix + i);
  const must = terms('m');
  const prefer = terms('p');
  const query = parsePeople(request({ must: must.map(x => [x]), prefer: prefer.map(x => [x]) }));
  let expected = 0;
  for (let p = 0; p <= 8; p++) {
    for (let m = 0; m <= 8; m++) {
      const text = ['.', ...must.slice(0, m), ...prefer.slice(0, p)].join(' ');
      const hit = peopleMatch(post(text, [...must, ...prefer]), query);
      assert.equal(hit.rank, expected++);
      assert.deepEqual(hit.mustText, Array.from({ length: m }, (_, i) => i));
      assert.deepEqual(hit.preferText, Array.from({ length: p }, (_, i) => i));
      assert.equal(hit.mustKeywords.length, 8);
      assert.equal(hit.preferKeywords.length, 8);
    }
  }
});

test('10,000 distinct synthetic addresses have equal rank for the same disclosure', () => {
  const query = parsePeople(request({ must: [['民宿', '民泊'], ['中日双语']], prefer: [['入住指南']] }));
  const body = post('在京都经营过民宿，中日双语', ['民泊運営', '入住指南']);
  const address = Buffer.alloc(32);
  for (let i = 0; i < 10_000; i++) {
    address.writeUInt32BE(i);
    body.owner = 'ew1:' + address.toString('base64url');
    assert.equal(peopleMatch(body, query).rank, 2);
  }
});

test('full-size input matches the fourth alternative in each group across both fields', () => {
  const groups = Array.from({ length: 16 }, (_, i) =>
    Array.from({ length: 4 }, (_, j) => String(i * 4 + j).padStart(96, 'x')));
  const keywords = groups.map(group => group[3]);
  const body = post(keywords.join(' ').padEnd(4096, '.'), keywords);
  const query = parsePeople(request({ must: groups.slice(0, 8), prefer: groups.slice(8) }));
  const all = [0, 1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(peopleMatch(body, query), {
    rank: 80, mustText: all, mustKeywords: all, preferText: all, preferKeywords: all,
  });
});
