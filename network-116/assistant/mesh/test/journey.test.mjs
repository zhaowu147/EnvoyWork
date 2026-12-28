import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startMesh } from '../../../mesh/index.mjs';
import { startSync } from '../../../sync/index.mjs';
import { createChat } from '../../chat/index.mjs';
import { openHost } from '../../host/index.mjs';
import { openPostbox } from '../../postbox/index.mjs';
import { createPublisher } from '../../publisher/index.mjs';
import { joinNetwork } from '../index.mjs';
import { permitted, query, sites } from './sites.mjs';

test('an independent two-hop index finds a new author, only the original group receives private mail', async t => {
  const graph = await sites(t, [
    { neighbors: [1] }, { neighbors: [2] }, { peer: 3, mail: true }, { peer: 2, mail: true },
  ]);
  const [entry, bridge, a, b] = graph;
  const workers = [];
  const folder = mkdtempSync(join(tmpdir(), 'ew116-join-'));
  const handles = [];
  function open(name, sources, create) {
    const host = openHost({ path: join(folder, name + '-host'), create });
    handles.push(host);
    const office = openPostbox({
      path: join(folder, name + '-office'), host, create, channels: [sources.local, sources.remote],
    });
    handles.push(office);
    const chat = createChat({ ...sources, office, authorize: async () => true });
    return { host, office, chat };
  }

  try {
    for (const site of graph) {
      const { directory, index, node: origin } = site;
      const peer = graph[site.peer]?.node;
      const neighbors = (site.neighbors ?? []).map(i => graph[i].node);
      if (peer) workers.push(startSync({ directory, origin, peer }));
      workers.push(startMesh({ directory, index, origin, peer, neighbors }));
    }
    const writer = await joinNetwork(b.node + '/agent/v1/SKILL.md', permitted);
    const sources = await writer.select({ mail: true });
    assert.ok(sources.local.node === b.node);
    const author = open('author', sources, true);
    const until = Date.now() + 600_000;
    const contact = await author.office.reserve(until);
    const publisher = createPublisher({ channel: sources.local, host: author.host, confirm: async () => true });
    const published = await publisher.publish({
      text: '京都的民宿管理经历，中日双语。', audience: 'public', contact, expiresAt: null, keywords: [],
    });
    assert.equal(published.status, 'published');
    author.office.close();
    author.host.close();

    const newcomer = await joinNetwork(entry.node + '/mcp', permitted);
    const deadline = performance.now() + 10_000;
    let found;
    do {
      const page = await newcomer.find(query);
      if (page.status === 'found') found = page.records[0];
      else await delay(75);
    } while (!found && performance.now() < deadline);
    assert.ok(found);
    const originals = await newcomer.resolve(found);
    assert.ok(originals.local.node === a.node && originals.remote.node === b.node);
    const reader = open('reader', originals, true);
    await reader.office.reserve(until);
    const question = await reader.chat.ask({
      record: found, scope: '入住指南中译日', text: '周五前能否完成？', until: until - 10_000,
    });
    assert.equal(question.status, 'stored');
    assert.equal(question.copies, 2);
    const returning = open('author', sources, false);
    const received = await returning.chat.receive();
    assert.equal(received.letters.length, 1);
    const [letter] = received.letters;
    assert.ok(letter.mid === question.mid);
    const answer = await returning.chat.accept({
      thread: letter.thread, text: '可以，仅这份指南。', until: until - 20_000,
    });
    assert.equal(answer.status, 'stored');
    const reply = await reader.chat.receive();
    assert.ok(reply.letters.length === 1 && reply.letters[0].mid === answer.mid);
    assert.ok(entry.searches > 0);
    assert.equal(bridge.searches + a.searches + b.searches, 0);
    assert.equal(entry.reads + bridge.reads + entry.submissions + bridge.submissions, 0);
    assert.equal(a.submissions, 0);
    assert.equal(b.submissions, 1);
  } finally {
    for (const handle of handles.reverse()) handle.close();
    await Promise.all(workers.map(worker => worker.stop()));
    rmSync(folder, { recursive: true, force: true });
  }
});
