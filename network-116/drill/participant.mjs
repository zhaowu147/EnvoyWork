// A new process for each visit. Nothing from a different participant's host
// is an input. The controller answers origin policy checks with booleans.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';

const scope = '入住指南中译日';
const terms = ['京都民宿', '中译日'];
const permitted = new Map();
let sequence = 0;
let step = 'START';

function allowNode(node) {
  const request = ++sequence;
  return new Promise(done => {
    permitted.set(request, done);
    process.send({ request, node });
  });
}

function requireThat(condition) {
  if (!condition) throw new Error('CHECK_FAILED');
}

async function eventually(probe) {
  const deadline = performance.now() + 20_000;
  do {
    const result = await probe();
    if (result) return result;
    await delay(125);
  } while (performance.now() < deadline);
  throw new Error('NOT_OBSERVED');
}

async function discover(api, entry, action) {
  step = 'JOIN';
  if (action === 'isolated') {
    try {
      await api.joinNetwork(entry, { allowNode });
    } catch (error) {
      requireThat(error.code === 'UNAVAILABLE' && sequence > 0);
      return null;
    }
    throw new Error('UNEXPECTED_ROUTE');
  }
  const network = await api.joinNetwork(entry, { allowNode });
  requireThat(network.node === new URL(entry).origin);
  return network;
}

// Poll only this one selected index. A hit must survive the original pair's
// double read. A partial result or an inaccessible source never proves absence.
async function find(network, action) {
  const removed = action === 'removed';
  const preferPosts = action === 'lookup';
  const version = action === 'revised' ? 2 : 1;
  step = 'FIND';
  return eventually(async () => {
    const result = preferPosts
      ? await network.lookup({ terms })
      : await network.find({ must: terms.map(word => [word]), prefer: [['入住指南']] });
    requireThat(result.scope === 'mesh' && result.coverage === 'local' && result.node === network.node);
    requireThat(['found', 'empty', 'partial'].includes(result.status));
    if (removed) return result.status === 'empty' && result.cursor === null && !result.records.length;
    if (result.status !== 'found' || result.records.length !== 1 || result.cursor !== null) return false;
    const [record] = result.records;
    if (record.body.version !== version) return false;
    if (!preferPosts) requireThat(result.evidence.length === 1 && result.evidence[0].rank === 11);
    return record;
  });
}

async function pairState(api, sources, row, status) {
  step = 'PAIR';
  const { owner, id, version } = row;
  return eventually(async () => {
    const state = await api.checkPair(sources, { owner, id });
    if (!state.confirmed || state.status !== status) return false;
    const { body } = state.record;
    requireThat(body.id === id && body.owner === owner && body.version === version);
    return state.record;
  });
}

async function publish(context, action) {
  const { api, host, sources, office, owner, hash } = context;
  const channel = sources.local;
  const version = { publish: 1, edit: 2, withdraw: 3 }[action];
  const draft = {
    text: '京都民宿入住指南中译日，' + (version === 1 ? '周五有空 ' : '周六有空 ') + randomUUID(),
    keywords: [], contact: office.route(), audience: 'public', expiresAt: null,
  };
  let prior;
  let approved = false;
  const publisher = api.createPublisher({
    channel, host,
    confirm(preview) {
      const expected = action === 'withdraw' ? prior.body : draft;
      approved = !approved && preview.action === action && preview.owner === owner
        && preview.node === channel.node && preview.peer === channel.peer && preview.pair === channel.pair
        && preview.version === version && preview.text === expected.text && preview.audience === 'public'
        && preview.expiresAt === null && same(preview.contact, expected.contact)
        && same(preview.keywords, expected.keywords)
        && (!prior || (preview.id === prior.body.id && preview.original?.text === prior.body.text));
      return approved;
    },
  });

  const rows = await publisher.list();
  requireThat(rows.length === (action === 'publish' ? 0 : 1));
  if (rows.length) prior = await pairState(api, sources, rows[0], 'active');
  step = 'PUBLISH';
  const result = action === 'publish' ? await publisher.publish(draft)
    : action === 'edit' ? await publisher.edit(prior.body.id, draft)
      : await publisher.withdraw(prior.body.id);
  const withdrawing = action === 'withdraw';
  requireThat(approved && result.status === (withdrawing ? 'withdrawn' : 'published')
    && result.owner === owner && result.version === version && (!prior || prior.body.id === result.id));
  const record = await pairState(api, sources, result, withdrawing ? 'withdrawn' : 'active');
  if (!withdrawing) requireThat(record.body.text === draft.text && same(record.body.contact, draft.contact));
  return {
    post: hash(record), previous: prior ? hash(prior) : null,
    identity: hash([owner]), key: hash([owner, result.id, channel.pair]),
  };
}

async function receive(chat, kind) {
  step = 'RECEIVE';
  const result = await chat.receive();
  requireThat(result.status === 'received' && result.letters.length === 1 && result.letters[0].kind === kind
    && result.available === 2 && result.total === 2 && result.more === false);
  const again = await chat.receive();
  requireThat(again.status === 'empty' && again.available === 2 && again.letters.length === 0);
  return result.letters[0];
}

async function correspond({ api, office, sources, owner, hash }, action, record) {
  let grant;
  let granted = false;
  const chat = api.createChat({
    office, ...sources,
    authorize(preview) {
      granted = !granted && grant && preview.action === grant.kind && preview.kind === grant.kind
        && preview.from === owner && preview.to === grant.to && preview.scope === scope
        && preview.text === grant.text && preview.until === grant.until
        && preview.basis.signature === grant.signature && same(preview.route, grant.route)
        && same(preview.reply, office.route()) && (!grant.thread || preview.thread === grant.thread);
      return granted === true;
    },
  });

  let question;
  let answer;
  let sent;
  if (action === 'ask') {
    step = 'ASK';
    const { contact, owner: to } = record.body;
    const until = Math.min(contact.until, office.route().until) - 1000;
    const text = '周五前能否完成八百字？' + randomUUID();
    grant = { kind: 'ask', to, text, until, signature: record.signature, route: contact };
    sent = await chat.ask({ record, text, scope, until });
    requireThat(granted && sent.status === 'stored' && sent.copies === 2);
    [question] = await chat.history(sent.thread);
    requireThat(question.text === text && question.mid === sent.mid);
  } else if (action === 'answer') {
    question = await receive(chat, 'ask');
    step = 'ANSWER';
    requireThat(question.to === owner && question.scope === scope);
    const { thread, from: to, basis, reply } = question;
    const until = question.until - 1000;
    const text = '可以，已核对本次来信。' + randomUUID();
    grant = { kind: 'accept', to, text, until, thread, signature: basis.signature, route: reply };
    sent = await chat.accept({ thread, text, until });
    requireThat(granted && sent.status === 'stored' && sent.copies === 2);
    const history = await chat.history(thread);
    requireThat(history.length === 2 && same(history[0], question));
    answer = history[1];
    requireThat(answer.text === text && answer.mid === sent.mid);
  } else {
    answer = await receive(chat, 'accept');
    step = 'CONFIRM';
    const history = await chat.history(answer.thread);
    requireThat(history.length === 2 && same(history[1], answer));
    [question] = history;
    requireThat(answer.to === owner && answer.from === record.body.owner && question.from === owner
      && question.to === answer.from && answer.basis.signature === record.signature
      && question.basis.signature === record.signature && answer.thread === question.thread);
    const taken = await chat.status(question.mid);
    requireThat(taken.status === 'taken' && taken.copies === 2);
  }
  return {
    identity: hash([owner]), post: record ? hash(record) : null,
    question: hash(question), answer: answer ? hash(answer) : null,
  };
}

async function visit({ action, entry, assistantRoot }) {
  step = 'IMPORT';
  const load = file => import(pathToFileURL(resolve(assistantRoot, file)).href);
  const api = await load('assistant/index.mjs');
  const { hashMail: hash } = await load('core/mail.mjs');
  const network = await discover(api, entry, action);
  if (!network) return { isolated: true };
  if (action === 'removed') {
    await find(network, action);
    step = 'REMOVAL';
    requireThat(await allowNode(network.node));
    const channel = await api.connectMeshNode(entry);
    const result = await channel.meshSearch({ terms });
    requireThat(result.scope === 'local' && result.records.length === 0 && result.cursor === null);
    return { removed: true };
  }
  const writer = ['publish', 'answer', 'edit', 'withdraw'].includes(action);
  const record = writer ? null : await find(network, action);
  if (['find', 'lookup', 'revised'].includes(action)) return { post: hash(record) };

  step = 'RESOLVE';
  const sources = writer ? await network.select({ mail: true }) : await network.resolve(record);
  const { local, remote } = sources;
  requireThat(writer ? local.node === network.node
    : ![local.node, remote.node].includes(network.node) && local.pair === record.body.pair);
  const create = action === 'publish' || action === 'ask';
  step = 'HOST';
  const host = await api.openHost({ path: resolve('host.sqlite'), create });
  let office;
  try {
    office = api.openPostbox({ path: resolve('office.sqlite'), create, host, channels: [local, remote] });
    if (create) await office.reserve(Date.now() + 300_000);
    const { state, owner } = await host.identity();
    requireThat(state === 'ready' && office.route()?.sites.length === 2);
    const context = { api, sources, host, owner, office, hash };
    if (['publish', 'edit', 'withdraw'].includes(action)) return await publish(context, action);
    return await correspond(context, action, record);
  } finally {
    try { office?.close(); } finally { await host.close(); }
  }
}

const [request] = await once(process, 'message');
process.on('message', ({ request, allowed }) => {
  permitted.get(request)?.(allowed === true);
  permitted.delete(request);
});
try {
  const report = await visit(request);
  process.send({ report });
} catch (error) {
  const safe = ['INVALID_INPUT', 'INVALID_RECORD', 'CAPACITY', 'UNAVAILABLE', 'CONFLICT', 'UNSUPPORTED'];
  process.send({ failure: step, code: safe.includes(error.code) ? error.code : 'CHECK_FAILED' });
  process.exitCode = 1;
} finally {
  process.disconnect();
}
