import assert from 'node:assert/strict';
import { createPrivateKey, sign as signRaw } from 'node:crypto';
import test from 'node:test';
import { generateIdentity, newId, sign } from '../client.mjs';
import { parseJSON, verify } from '../verify.mjs';

const invalid = { code: 'INVALID', message: 'INVALID' };
const limit = { code: 'LIMIT' };
const provider = newId();
const space = newId();
const identity = await generateIdentity();
const actor = identity.address;
const privateKey = createPrivateKey({
  key: Buffer.from(identity.privateKey, 'base64url'), type: 'pkcs8', format: 'der',
});
const at = 1_800_000_000_000;
const request = action => sign(identity, provider, action, { at });
const file = { op: 'put', space, file: newId(), base: 0, name: 'illustration.png', content: 'AQ==' };
const create = { op: 'create', title: 'Test', role: 'buyer', rules: 'trade-3.1' };

// A correctly signed but invalid object must still fail the server's checks.
async function rejectAction(action) {
  await assert.rejects(request(action), invalid);
  const body = { v: 1, provider, actor, as: actor, rid: newId(), at, action };
  const bytes = Buffer.from('envoywork.trade.3.1.action\n' + JSON.stringify(body));
  const signature = signRaw(null, bytes, privateKey).toString('base64url');
  assert.throws(() => verify({ ...body, signature }, provider, at), invalid);
}

test('strict JSON checks decoded keys, strings, numbers and the entire document', () => {
  const valid = [
    '  \n{}\r\t', 'false', 'null', '-9007199254740991', '9007199254740991',
    '[true, false , null , 0, -12]', '{"a":[{"a":123},{"a":456}]}',
    '{"__proto__":true,"constructor":false}', '{"id":1,"Id":2}',
    JSON.stringify(['\u0000', '\\', '"', '🗂️', 'X\nY', '\u2028']),
    '"\\ud83d\\ude00"', '{"a\\\"a":1,"b":{"a\\\"a":true}}',
  ];
  for (const text of valid) assert.deepEqual(parseJSON(text), JSON.parse(text));
  for (const raw of [
    null, true, {}, '', ' ', '01', '1e0', '1.0', '1.5', '-0', '-01',
    '9007199254740992', '-9007199254740992', '0x12', '+1', 'NaN', 'Infinity',
    '{', '[]{}', 'true false', '[,]', '[1,]', '{"a":1,}', '{"a" 1}', '[false true]',
    '\ufeff{}', '\u00a0{}', '"trailing"suffix', '"bad\\q"', '"raw\nnewline"',
    '"\\udfff"', '"\\ud800"', '"\ud800"', '{"\\ud800":0}',
    '{"op":"say","op":"say"}', '{"x":{"op":true,"\\u006fp":true}}',
    '{"params":{"arguments":{"packet":{"action":{"op":1,"op":2}}}}}',
    '[{"a":"one","\\u0061":"two"}]', '{"__proto__":1,"__proto__":2}',
  ]) assert.throws(() => parseJSON(raw), invalid);
  assert.equal({}.polluted, undefined);
});

test('JSON nesting, total values and UTF-8 size have hard limits', () => {
  const nested = n => '['.repeat(n) + '1' + ']'.repeat(n);
  assert.ok(parseJSON(nested(32)));
  assert.throws(() => parseJSON(nested(33)), limit);
  assert.throws(() => parseJSON('[' + '0,'.repeat(32767) + '1]'), limit);
  assert.equal(parseJSON(' '.repeat(2 * 1024 * 1024 - 1) + '1'), 1);
  assert.throws(() => parseJSON('"' + 'é'.repeat(1024 * 1024) + '"'), invalid);
  assert.throws(() => parseJSON('"private details' + '\\'.repeat(20)), error =>
    error.code === 'INVALID' && error.message === 'INVALID' && !error.cause);
});

test('field sets, ID spelling, exact rules, cursor types and positive integers', async () => {
  const badAddress = 'trade1_' + 'A'.repeat(42) + 'B';
  for (const action of [
    null, [], {}, { op: 'constructor' }, { op: 'amount', space }, { ...create, space },
    { ...create, title: '' }, { ...create, role: 'reviewer' }, { ...create, rules: 'trade-4' },
    { op: 'preview' }, { op: 'preview', space: 'F'.repeat(32) },
    { op: 'request', space, creator: actor }, { op: 'request', space, creator: actor, rules: 'other' },
    { op: 'admit', space, candidate: badAddress }, { op: 'close', space, role: 'buyer' },
    { op: 'say', space, text: '' }, { op: 'say', space, text: '\ud800' },
    { ...file, base: '0' }, { ...file, base: -1 }, { ...file, base: -0 }, { ...file, file: 'f' },
    { op: 'grant', space, agent: actor, until: 0 }, { op: 'grant', space, agent: actor, until: 2 ** 53 },
    { op: 'revoke', space, agent: badAddress }, { op: 'receipt', space, target: 'bad' },
    { op: 'receipt', target: newId(), space: null }, { op: 'receipt', target: newId(), extra: 1 },
    { op: 'list', space, after: '' }, { op: 'list', after: 0 }, { op: 'list' },
    { op: 'get', space, file: file.file, version: 0 }, { op: 'get', space, file: file.file, version: 1.5 },
    { op: 'history', space, after: '' }, { op: 'audit', space, after: -1 }, { op: 'audit', after: 0 },
    { op: 'history', space, after: Infinity }, { op: 'history', space, after: NaN },
  ]) await rejectAction(action);
  for (const options of [
    null, [], { rid: undefined }, { as: null }, { rid: '' }, { at: 0 }, { at: NaN },
    { at: -2 }, { at: Infinity }, { at: '1' }, { at: 2 ** 53 }, { actor },
  ]) await assert.rejects(sign(identity, provider, create, options), invalid);
  for (const target of [null, { provider }, 'A'.repeat(32), '0123']) {
    await assert.rejects(sign(identity, target, create), invalid);
  }
});

test('UTF-8 byte boundaries preserve all participant text without trimming or normalization', async () => {
  for (const [base, key, bytes] of [
    [create, 'title', 160], [{ op: 'say', space }, 'text', 8192], [file, 'name', 180],
  ]) {
    const content = 'é'.repeat(bytes / 2);
    const packet = await request({ ...base, [key]: content });
    assert.equal(verify(packet, provider, at).action[key], content);
    await rejectAction({ ...base, [key]: content + 'x' });
  }
  for (const text of ['  Leading and trailing spaces.  ', 'abc\r\n\t', 'e\u0301', 'é', '📁/📎']) {
    const packet = await request({ op: 'say', space, text });
    assert.equal(verify(parseJSON(JSON.stringify(packet)), provider, at).action.text, text);
  }
});

test('file names must be safe basenames and content must be canonical padded standard base64', async () => {
  for (const name of ['', ' ', '.', '..', '../a', '/a', 'a\\b', 'a:b', 'a\u0000b', 'a\u0080b',
    'a\u202eb', 'a\u2068b', 'con.txt', 'NUL', 'lPt9.pdf', 'COM1', 'last.', 'last ']) {
    await rejectAction({ ...file, name });
  }
  for (const content of ['', 'A', 'AQ', 'AQ=', 'AB==', 'AAB=', 'AQ===', '-_8=', '/w==\n',
    '====', 'AA=A', 'A A=', 'AA\n=', 'AAA==AAA', 'AA==AA==', 'AABB=AAA', '🐈==']) {
    await rejectAction({ ...file, content });
  }
  for (const content of ['AA==', 'AAE=', 'AAEC', '+/8=', '////', '/////w==']) {
    assert.ok(verify(await request({ ...file, content }), provider, at));
  }
});

test('one MiB plus its signature fits the transport, one additional file byte fails', async () => {
  const raw = Buffer.alloc(1024 * 1024 + 1, 255);
  const content = raw.subarray(1).toString('base64');
  const packet = await request({ ...file, content });
  const envelope = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'trade', arguments: { packet } } });
  assert.ok(Buffer.byteLength(envelope) < 2 * 1024 * 1024);
  const decoded = parseJSON(envelope).params.arguments.packet;
  assert.ok(verify(decoded, provider, at).action.content === content);
  await rejectAction({ ...file, content: raw.toString('base64') });
});

test('unknown, inherited, hidden or accessor fields cannot reach verification', async () => {
  const packet = await request(create);
  const accessor = { ...create };
  let count = 0;
  Object.defineProperty(accessor, 'title', { get() { count++; return 'Test'; } });
  const hidden = Object.defineProperty({ ...create }, 'extra', { value: true });
  for (const action of [accessor, hidden, { ...create, [Symbol()]: true },
    Object.assign(Object.create({ inherited: true }), create)]) {
    await assert.rejects(request(action), invalid);
    assert.throws(() => verify({ ...packet, action }, provider, at), invalid);
  }
  assert.equal(count, 0);
  assert.throws(() => verify(new Proxy(packet, {}), provider, at), invalid);
  assert.throws(() => verify({ ...packet, action: new Proxy(create, {}) }, provider, at), invalid);
  assert.throws(() => verify({ ...packet, privateKey: 'hidden' }, provider, at), invalid);
});

test('an accidental paste or upload of the active signing key stays local', async () => {
  for (const action of [
    { ...create, title: identity.privateKey },
    { op: 'say', space, text: 'Local file ' + JSON.stringify(identity) },
    { ...file, name: identity.privateKey },
    { ...file, content: Buffer.from(JSON.stringify(identity)).toString('base64') },
    { ...file, content: Buffer.from(identity.privateKey, 'base64url').toString('base64') },
  ]) {
    await assert.rejects(request(action), err =>
      err.code === 'DENIED' && err.message === 'DENIED' && !err.cause);
  }
});
