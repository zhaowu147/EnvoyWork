import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createOwner, pairId, signPost } from '../../core/index.mjs';
import { signCard } from '../../core/mesh.mjs';
import { newPeopleRequest } from '../../core/people.mjs';
import { createGateway } from '../index.mjs';
import { jsonHeaders, local, unused } from './local.mjs';

const origin = 'http://localhost:7211';
const pair = pairId('http://localhost:7212', 'http://localhost:7213');
const epoch = 'A'.repeat(22);
const lookup = { terms: ['inn'], limit: 3, cursor: 'previous' };
const path = '/v6/search';
const opts = { _meta: { 'envoywork.com/mesh': 1 } };

function publish(id) {
  const { owner, privateKey } = createOwner();
  return signPost({
    action: 'publish', owner, id, pair, version: 1, text: 'inn',
    keywords: [], audience: 'public', contact: false, expiresAt: null,
  }, privateKey);
}

// The gateway transports an opaque proof. Trust and signature checks belong to the assistant.
function sampleProof() {
  const at = Date.now();
  return {
    seq: 1, siblings: Array(53).fill(null),
    seal: {
      body: {
        v: 9, node: 'http://localhost:7214', pair, stamp: epoch, key: createOwner().owner,
        tip: 1, root: 'A'.repeat(43), at, until: at + 30000,
      },
      signature: 'A'.repeat(86),
    },
  };
}

async function fixture(t, display, peer) {
  const { owner, privateKey } = createOwner();
  const records = ['third', 'first', 'second'].map(publish);
  const inputs = [];
  const index = {
    key: owner, peopleEpoch: epoch, changes() {},
    signCard: body => signCard(body, privateKey),
    search(input) {
      inputs.push(structuredClone(input));
      const page = { records, cursor: 'next' };
      if (input.mode) Object.assign(page, { mode: input.mode, requestId: input.requestId });
      return page;
    },
  };
  const client = await local(t, { peopleEpoch: epoch, changes() {} }, {
    origin, mesh: { index, neighbors: [] }, display, peer,
  });
  return { client, inputs, records };
}

async function both(client, query, expected) {
  const reply = await client.post(path, query);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.ok(isDeepStrictEqual(reply.json(), expected));
  const { result } = (await client.rpc('tools/call', { name: 'meshSearch', arguments: query })).json();
  assert.ok(result && !result.isError);
  assert.ok(isDeepStrictEqual(result.structuredContent, expected));
  assert.ok(isDeepStrictEqual(JSON.parse(result.content[0].text), expected));
}

test('display is advertised separately and only on the negotiated mesh tool', async t => {
  assert.throws(() => createGateway({ directory: unused, display: () => null }), /INVALID_DISPLAY/);
  for (const [enabled, peer] of [[false], [true], [true, 'http://localhost:7212']]) {
    const { client } = await fixture(t, enabled ? () => null : undefined, peer);
    const described = (await client.call('describe', {})).structuredContent;
    const home = (await client.send('/')).json();
    for (const info of [home, described, (await client.send('/.well-known/envoywork.json')).json()]) {
      assert.equal(info.display, enabled ? 1 : undefined);
      assert.deepEqual(Object.keys(info.mesh).sort(), ['card', 'version']);
      assert.ok(isDeepStrictEqual(home.mesh, info.mesh));
      assert.equal(info.mesh.card.body.peer, peer ?? null);
    }
    const guide = (await client.send('/agent/v1/SKILL.md')).text;
    assert.ok(guide === described.guide && guide.includes('"display":1') === enabled);
    const init = (await client.rpc('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'qa', version: '1' },
    })).json().result;
    assert.ok(init.instructions.includes('envoywork.com/mesh'));
    assert.equal(init.instructions.includes('display:1'), enabled);
    const old = (await client.rpc('tools/list', {})).json().result.tools;
    assert.deepEqual(old.map(tool => tool.name), ['describe', 'search', 'read', 'submit']);
    const tools = (await client.rpc('tools/list', opts)).json().result.tools;
    assert.equal(tools.length, 5);
    for (const tool of tools) {
      const supported = enabled && tool.name === 'meshSearch';
      assert.equal(JSON.stringify(tool.inputSchema).includes('"display"'), supported);
      if (supported) {
        for (const branch of tool.inputSchema.oneOf) {
          assert.equal(branch.properties.display.const, 1);
          assert.ok(!branch.required.includes('display'));
        }
      }
    }
  }
});

test('50 worst-case posts fall back once at the actual MCP envelope limit without losing false', async t => {
  // Synthetic producer at the transport byte limit. Real witness proofs are
  // shorter. This checks wire accounting, not the validity of the padded path.
  const large = sampleProof();
  large.siblings[0] = '';
  large.siblings[0] = 'x'.repeat(6144 - Buffer.byteLength(JSON.stringify(large)));
  assert.equal(Buffer.byteLength(JSON.stringify(large)), 6144);
  const { client, records, inputs } = await fixture(t, record => record === records[0] ? false : large);
  const { owner, privateKey } = createOwner();
  records.length = 0;
  for (let i = 0; i < 50; i++) {
    records.push(signPost({
      action: 'publish', owner, pair, id: String(i).padStart(80, 'x'), version: 1,
      text: 'inn' + '\0'.repeat(4093), audience: 'public', contact: false, expiresAt: null,
      keywords: Array.from({ length: 16 }, (_, k) => String(k).padStart(96, '\0')),
    }, privateKey));
  }
  const args = { terms: ['inn'], limit: 50, display: 1 };
  const http = await client.post(path, args);
  const data = http.json();
  assert.ok(data.proofs[0] === false && data.proofs.slice(1).every(proof => isDeepStrictEqual(proof, large)));
  const full = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  const max = 4 * 1024 * 1024;
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > max);
  for (const version of ['2025-11-25', '2025-03-26']) {
    const rpc = await client.rpc('tools/call', { name: 'meshSearch', arguments: args },
      { 'MCP-Protocol-Version': version });
    assert.ok(rpc.status === 200 && Buffer.byteLength(rpc.text) <= max);
    const { result } = rpc.json();
    const page = JSON.parse(result.content[0].text);
    assert.ok(isDeepStrictEqual(page.records, records));
    if (version === '2025-03-26') {
      assert.ok(!result.structuredContent && isDeepStrictEqual(page.proofs, data.proofs));
    } else {
      assert.ok(isDeepStrictEqual(result.structuredContent, page));
      assert.deepEqual(page.proofs, [false, ...Array(49).fill(null)]);
    }
  }
  assert.equal(inputs.length, 3);
});

test('lookup and people keep their inputs, order and cursor across HTTP and MCP', async t => {
  const proof = sampleProof();
  const proofs = [proof, false, null];
  const seen = [];
  const { client, inputs, records } = await fixture(t, record => {
    seen.push(record.body.id);
    return proofs[records.findIndex(item => item.signature === record.signature)];
  });
  const people = { mode: 'people', must: [['inn']], requestId: newPeopleRequest(epoch), limit: 3 };
  for (const query of [lookup, people]) {
    inputs.length = seen.length = 0;
    const page = { records, scope: 'local', cursor: 'next' };
    if (query.mode) Object.assign(page, { mode: query.mode, requestId: query.requestId });
    await both(client, query, page);
    assert.equal(seen.length, 0);
    await both(client, { ...query, display: 1 }, { ...page, proofs });
    assert.equal(inputs.length, 4);
    assert.ok(inputs.every(input => isDeepStrictEqual(input, query)));
    const ids = records.map(record => record.body.id);
    assert.deepEqual(seen, [...ids, ...ids]);
  }
});

test('one unavailable or oversized proof does not erase another slot’s refusal', async t => {
  const oversized = sampleProof();
  oversized.siblings[0] = 'x'.repeat(6145);
  const { client, records } = await fixture(t, record => {
    if (record.body.id === 'third') throw new Error('unavailable');
    return record.body.id === 'first' ? false : oversized;
  });
  await both(client, { ...lookup, display: 1 }, {
    records, scope: 'local', cursor: 'next', proofs: [null, false, null],
  });
});

test('disabled, malformed, duplicate and non-mesh display requests never reach the index', async t => {
  for (const enabled of [false, true]) {
    const { client, inputs } = await fixture(t, enabled ? () => false : undefined);
    const invalid = enabled ? [0, true, '1', null, 2] : [1];
    for (const display of invalid) {
      const args = { ...lookup, display };
      assert.equal((await client.post(path, args)).status, 400);
      assert.equal((await client.call('meshSearch', args)).isError, true);
    }
    const duplicate = await client.send(path, {
      method: 'POST', headers: jsonHeaders, body: '{"terms":["inn"],"display":1,"display":1}',
    });
    assert.equal(duplicate.status, 400);
    const args = { ...lookup, display: 1 };
    assert.equal((await client.post('/v1/search', args)).status, 400);
    assert.equal((await client.call('search', args)).isError, true);
    assert.equal(inputs.length, 0);
  }
});
