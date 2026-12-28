// One synthetic participant in a separate process. Only the staged assistant
// and this participant's two private files are accessible. No private body,
// public address, signing material or receipt is returned to the test runner.
import { on } from 'node:events';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

async function access(api, { entry, peer, origins, subject, searchFirst }) {
  if (origins) {
    // The host grants access to test origins. Only the selected entry may
    // receive the query. No peer, author, record ID or group is supplied.
    const network = await api.joinNetwork(entry, { allowNode: async node => origins.includes(node) });
    if (!searchFirst) return { sources: await network.select({ mail: true }) };
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline && network.node === new URL(entry).origin) {
      const page = await network.find({ must: [[subject]] });
      if (page.records.length === 1) {
        const [record] = page.records;
        return { record, sources: await network.resolve(record) };
      }
      await delay(100);
    }
    throw new Error('No verified result at selected entry');
  }
  const allowPeer = async (value, local) => value === peer && local === new URL(entry).origin;
  const sources = peer ? await api.connectPair(entry, { allowPeer }) : { local: await api.connect(entry) };
  return { sources };
}

async function open(input) {
  const api = await import(pathToFileURL(resolve('assistant/index.mjs')).href);
  const { folder, create, until, marker, subject = '合成民宿翻译' } = input;
  const selected = await access(api, input);
  const { sources } = selected;
  const { local, remote } = sources;
  const channels = remote ? [local, remote] : [local];
  const host = await api.openHost({ path: join(folder, 'host.sqlite'), create });
  let office;
  try {
    office = api.openPostbox({ path: join(folder, 'office.sqlite'), create, host, channels });
    if (create) await office.reserve(until);
  } catch (error) {
    office?.close();
    await host.close();
    throw error;
  }
  const finder = api.createPeopleFinder(sources);
  let confirmed = false;
  let expected;
  let previewed = false;
  const publisher = api.createPublisher({
    channel: local, host,
    confirm: async preview => confirmed && preview.action === expected && (preview.action === 'withdraw'
      || isDeepStrictEqual(preview.contact, office.route())),
  });
  const chat = api.createChat({
    office, ...sources,
    authorize: async preview => {
      previewed = preview.action === expected
        && (['reject', 'stop'].includes(expected) || preview.text === marker);
      return confirmed && previewed;
    },
  });
  let record = selected.record;
  const scope = '翻译时间';
  const text = marker;
  async function act({ action, grant, thread, mid, id }) {
    confirmed = grant === true;
    expected = action;
    previewed = false;
    switch (action) {
      case 'ready':
        return { sites: office.route()?.sites.length ?? 0 };
      case 'publish': {
        const result = await publisher.publish({
          text: subject, keywords: [], audience: 'public', contact: office.route(), expiresAt: null,
        });
        return { status: result.status, id: result.id };
      }
      case 'withdraw':
        return { status: (await publisher.withdraw(id)).status };
      case 'discover': {
        const result = await finder.find({ must: [[subject]] });
        record = result.records[0];
        return { status: result.status, sites: record?.body.contact?.sites?.length ?? 0 };
      }
      case 'receive': {
        const { status, letters, available, total } = await chat.receive();
        return {
          status, available, total,
          letters: letters.map(letter => ({
            kind: letter.kind, thread: letter.thread, mid: letter.mid, matches: letter.text === marker,
          })),
        };
      }
      case 'history':
        return { kinds: (await chat.history(thread)).map(letter => letter.kind) };
      case 'remaining': {
        const { available, total, packets } = await office.pull();
        return { available, total, remaining: packets.length };
      }
    }
    let result;
    switch (action) {
      case 'ask': result = await chat.ask({ record, scope, text, until: until - 60_000 }); break;
      case 'accept': result = await chat.accept({ thread, text, until: until - 120_000 }); break;
      case 'say': result = await chat.say({ thread, text }); break;
      case 'reject': result = await chat.reject({ thread }); break;
      case 'stop': result = await chat.stop({ thread }); break;
      case 'retry': result = await chat.retry(mid); break;
      case 'status': result = await chat.status(mid); break;
      default: throw new Error('Unknown test action');
    }
    return {
      status: result.status, mid: result.mid, thread: result.thread,
      copies: result.copies, previewed,
    };
  }
  return {
    act,
    async close() {
      try { office.close(); } finally { await host.close(); }
    },
  };
}

if (process.argv[2] === '--mail-actor') {
  let actor;
  try {
    for await (const [input] of on(process, 'message', { close: ['disconnect'] })) {
      if (input.action === 'close') break;
      try {
        actor ??= await open(input);
        process.send(await actor.act(input));
      } catch (error) {
        const code = error?.code;
        process.send({ error: typeof code === 'string' && /^[A-Z_]{1,32}$/.test(code) ? code : 'FAILURE' });
      }
    }
    await actor?.close();
  } finally {
    if (process.connected) process.disconnect();
  }
}
