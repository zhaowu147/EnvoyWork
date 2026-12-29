import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual, types } from 'node:util';
import * as core from '../../core/index.mjs';
import { verifyCard } from '../../core/mesh.mjs';
import { parsePeople, peopleMatch } from '../../core/people.mjs';
import { maxActionMs, maxFindMs, withDeadline } from '../finder/index.mjs';
import { prepareRead, supportsBatch, verifyRead } from './batch.mjs';
import { checkedReceipt, mailPath, prepareMail } from './mail.mjs';
import { Failure, check, createExchange, decode, exact, object, refusal } from './wire.mjs';

const paths = {
  home: '/', skill: '/agent/v1/SKILL.md', manifest: '/.well-known/envoywork.json',
  mcp: '/mcp', search: '/v1/search', read: '/v1/read', submit: '/v1/submit',
};
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const actions = ['describe', 'search', 'read', 'submit'];
const publicReads = new Set(['describe', 'search', 'meshSearch', 'read', 'readBatch']);
const timeout = 5000;
const meshPath = '/v6/search';
const changesPath = '/v6/changes';
const anyPair = Symbol('mesh');

function destination(entry) {
  const absolute = /^https?:\/\/[^/?#@%\\\s\p{Cc}]+(?:\/|\/agent\/v1\/SKILL\.md|\/mcp)?$/iu;
  check(typeof entry === 'string' && entry.length <= 1024 && absolute.test(entry), 'INVALID_INPUT');
  const url = URL.parse(entry);
  check(url && [paths.home, paths.skill, paths.mcp].includes(url.pathname)
    && url.port !== '0' && url.hostname.length <= 253, 'INVALID_INPUT');
  const local = url.hostname === 'localhost' || url.hostname === '[::1]'
    || (isIPv4(url.hostname) && url.hostname.startsWith('127.'));
  check(url.protocol === 'https:' || local, 'INVALID_INPUT');
  return { node: url.origin, path: url.pathname };
}

// The published guide embeds one compact "mesh":{...} declaration. Only a
// verified rotation of the very same card may justify another public GET.
function guideMatches(text, info, kind, started) {
  const { node, peer, pair } = info;
  const domain = pair ? 'envoywork.discovery.116.pair' : 'envoywork.discovery.116.post';
  check(typeof text === 'string' && text.includes(domain));
  const words = new Set(text.split(/[\s`<>()"'，。、]+/u));
  for (const name of ['manifest', 'search', 'read', 'submit']) check(words.has(node + paths[name]));
  if (pair) check(words.has(peer) && words.has(pair));
  if (info.people) check(text.includes(info.people.epoch));
  if (info.mail) check(words.has(node + mailPath) && text.includes(info.mail.key));
  if (kind !== 'mesh') return true;
  const current = info.mesh.card;
  check(words.has(node + meshPath) && words.has(node + changesPath)
    && text.includes(current.body.epoch));
  const tag = '"mesh":';
  const lines = text.split('\n').filter(line => line.includes(tag + '{'));
  if (!lines.length) {
    check(text.includes(current.signature));
    return true;
  }
  check(lines.length === 1);
  const line = lines[0];
  const prior = decode(line.slice(line.indexOf(tag) + tag.length, line.lastIndexOf('}') + 1));
  if (isDeepStrictEqual(prior, info.mesh)) {
    check(text.includes(current.signature));
    return true;
  }
  check(started !== undefined && exact(prior, ['version', 'card']) && prior.version === 1);
  const before = verifyCard(prior.card, node, started);
  const { at, until } = current.body;
  check(before.at < at && isDeepStrictEqual({ ...before, at, until }, current.body));
  return false;
}

function verifiedCard(info, node) {
  check(Object.hasOwn(info, 'mesh'), 'UNSUPPORTED');
  check(exact(info.mesh, ['version', 'card']));
  check(info.mesh.version === 1, 'UNSUPPORTED_VERSION');
  check(info.capabilities.includes('meshSearch') && info.endpoints.meshSearch === node + meshPath
    && info.endpoints.meshChanges === node + changesPath);
  const { card } = info.mesh;
  const body = verifyCard(card, node);
  check(body.peer === (info.peer ?? null) && body.mailKey === (info.mail?.key ?? null));
  Object.freeze(body.neighbors);
  return Object.freeze({ body: Object.freeze(body), signature: card.signature });
}

function verifySite(info, node, kind, version) {
  const paired = kind === 'mesh' ? info.phase === 3 : kind === 'pair';
  check(info.network === 'EnvoyWork' && info.node === node);
  check(info.version === '116' && info.phase === (paired ? 3 : 1), 'UNSUPPORTED_VERSION');
  if (paired) {
    check(info.scope === 'pair' && typeof info.peer === 'string' && typeof info.pair === 'string');
    check(core.pairId(node, info.peer) === info.pair);
  } else {
    check(info.scope === 'local' && !Object.hasOwn(info, 'pair') && !Object.hasOwn(info, 'peer'));
  }
  check(Number.isSafeInteger(info.expiresAt) && info.expiresAt > Date.now());
  check(Array.isArray(info.capabilities) && actions.every(name => info.capabilities.includes(name)),
    'UNSUPPORTED');
  if (Object.hasOwn(info, 'people')) {
    check(exact(info.people, ['version', 'epoch']));
    check(info.people.version === 1, 'UNSUPPORTED_VERSION');
    const { epoch } = info.people;
    check(typeof epoch === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(epoch));
  }
  check(object(info.endpoints));
  for (const [key, path] of Object.entries(paths)) check(info.endpoints[key] === node + path);
  const mail = Object.hasOwn(info, 'mail');
  check(info.capabilities.includes('mail') === mail && Object.hasOwn(info.endpoints, 'mail') === mail);
  if (mail) {
    check(exact(info.mail, ['version', 'key']) && core.isOwner(info.mail.key));
    check(info.mail.version === 1, 'UNSUPPORTED_VERSION');
    check(info.endpoints.mail === node + mailPath);
  }
  const card = kind === 'mesh' ? verifiedCard(info, node) : undefined;
  if (card && Object.hasOwn(info, 'display')) check(info.display === 1, 'UNSUPPORTED_VERSION');
  if (version) {
    check(Array.isArray(info.mcpVersions) && info.mcpVersions.includes(version), 'UNSUPPORTED_VERSION');
    check(guideMatches(info.guide, info, kind));
  }
  return card;
}

function connectionInfo(info, card, call, batchListed = true) {
  return {
    call, card, peer: info.peer, pair: info.pair, display: card && info.display === 1,
    expiresAt: card ? Math.min(info.expiresAt, card.body.until) : info.expiresAt,
    peopleEpoch: info.people?.epoch, mailKey: info.mail?.key,
    batchRead: batchListed && supportsBatch(info),
  };
}

function toolNames(list, kind) {
  check(!Object.hasOwn(list, 'nextCursor') && Array.isArray(list.tools)
    && list.tools.length <= 32, 'UNSUPPORTED');
  const names = new Set();
  for (const tool of list.tools) {
    const name = tool?.name;
    check(typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(name)
      && name !== 'sign' && !names.has(name), 'UNSUPPORTED');
    if (actions.includes(name) || ['mail', 'meshSearch', 'readBatch'].includes(name)) {
      check(tool.inputSchema?.type === 'object', 'UNSUPPORTED');
    }
    names.add(name);
  }
  check(actions.every(name => names.has(name)) && (kind !== 'mesh' || names.has('meshSearch')),
    'UNSUPPORTED');
  return names;
}

async function mcp(node, budget, kind, exchange) {
  let version;
  let nextId = 0;
  async function rpc(method, params, requestBudget, maxBytes) {
    const id = ++nextId;
    const data = { jsonrpc: '2.0', id, method, params };
    const reuse = method === 'initialize' || method === 'tools/list'
      || (method === 'tools/call' && publicReads.has(params.name));
    const reply = await exchange(paths.mcp, requestBudget, { data, version, maxBytes, reuse });
    check(reply.jsonrpc === '2.0' && reply.id === id);
    if (exact(reply, ['jsonrpc', 'id', 'error']) && reply.error?.code === -32601) {
      throw new Failure('UNSUPPORTED');
    }
    check(exact(reply, ['jsonrpc', 'id', 'result']) && object(reply.result));
    return reply.result;
  }

  async function call(name, args, requestBudget, maxBytes) {
    const result = await rpc('tools/call', { name, arguments: args }, requestBudget, maxBytes);
    check(Array.isArray(result.content) && result.content.length === 1);
    const [item] = result.content;
    check(item?.type === 'text' && typeof item.text === 'string');
    const value = decode(item.text);
    if (version !== '2025-03-26' || Object.hasOwn(result, 'structuredContent')) {
      check(isDeepStrictEqual(value, result.structuredContent));
    }
    if (result.isError === true) refusal(value);
    check(result.isError === false);
    return value;
  }

  const init = await rpc('initialize', {
    protocolVersion: versions[0], capabilities: {},
    clientInfo: { name: 'envoywork-connection', version: '116.1' },
  }, budget);
  version = init.protocolVersion;
  check(versions.includes(version), 'UNSUPPORTED_VERSION');
  check(object(init.capabilities?.tools) && typeof init.serverInfo?.name === 'string'
    && typeof init.serverInfo.version === 'string', 'UNSUPPORTED');
  await exchange(paths.mcp, budget, {
    version, data: { jsonrpc: '2.0', method: 'notifications/initialized' }, format: 'empty', maxBytes: 0, reuse: true,
  });
  const params = kind === 'single' ? {} : { _meta: { 'envoywork.com/batchRead': 1 } };
  if (kind === 'mesh') params._meta['envoywork.com/mesh'] = 1;
  const names = toolNames(await rpc('tools/list', params, budget), kind);
  const info = await call('describe', {}, budget);
  const card = verifySite(info, node, kind, version);
  check(names.has('mail') === Boolean(info.mail), 'UNSUPPORTED');
  return connectionInfo(info, card, call, kind !== 'single' && names.has('readBatch'));
}

async function open(node, path, kind, budget) {
  const exchange = createExchange(node);
  if (path === paths.mcp) return mcp(node, budget, kind, exchange);
  const started = Date.now();
  const text = path === paths.skill ? await exchange(path, budget, { format: 'guide' }) : null;
  const info = await exchange(path === paths.home ? paths.home : paths.manifest, budget);
  const card = verifySite(info, node, kind);
  if (text !== null && !guideMatches(text, info, kind, started)) {
    const updated = await exchange(path, budget, { format: 'guide' });
    check(guideMatches(updated, info, kind));
  }
  const operations = { ...paths, readBatch: paths.read, mail: mailPath, meshSearch: meshPath };
  return connectionInfo(info, card, (name, data, requestBudget, maxBytes) =>
    exchange(operations[name], requestBudget, { data, maxBytes, reuse: publicReads.has(name) }));
}

// Snapshot only plain, explicitly allowed values before awaiting a refresh.
// Never stringify a caller's object, which might contain getters or toJSON.
function plain(value, allowed) {
  check(!types.isProxy(value) && object(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value)), 'INVALID_INPUT');
  const copy = {};
  for (const key of Reflect.ownKeys(value)) {
    check(allowed.includes(key), 'INVALID_INPUT');
    const property = Object.getOwnPropertyDescriptor(value, key);
    check(property.enumerable && Object.hasOwn(property, 'value'), 'INVALID_INPUT');
    copy[key] = property.value;
  }
  return copy;
}

export function cursor(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && value.isWellFormed() && !/\p{Cc}/u.test(value);
}

function prepare(name, input, pair) {
  if (name === 'submit') {
    try {
      const body = core.verifyPost(input);
      check(body.pair === pair, 'INVALID_RECORD');
      return { args: { body, signature: input.signature } };
    } catch {
      throw new Failure('INVALID_RECORD');
    }
  }
  if (name === 'read' || name === 'readBatch') {
    return { args: prepareRead(input, name === 'readBatch') };
  }
  if (name === 'meshSearch' && !types.isProxy(input) && object(input) && Object.hasOwn(input, 'display')) {
    // Keep the opt-in outside the original query schema and cursor binding.
    const query = plain(input, ['display', 'terms', 'mode', 'requestId', 'must', 'prefer', 'owner', 'limit', 'cursor']);
    check(query.display === 1, 'INVALID_INPUT');
    delete query.display;
    const prepared = prepare(name, query, pair);
    prepared.args.display = 1;
    return prepared;
  }
  if (!types.isProxy(input) && object(input) && Object.hasOwn(input, 'mode')) {
    try {
      // parsePeople validates every data descriptor before we take a snapshot.
      // Send the original spelling. Normalization can expand a valid 96-byte word.
      const people = parsePeople(input);
      return { args: structuredClone(input), people };
    } catch {
      throw new Failure('INVALID_INPUT');
    }
  }
  return { args: prepareTextSearch(input) };
}

export function prepareTextSearch(input) {
  const query = plain(input, ['terms', 'limit', 'cursor']);
  const { terms } = query;
  check(!types.isProxy(terms) && Array.isArray(terms) && terms.length > 0 && terms.length <= 8
    && Object.getPrototypeOf(terms) === Array.prototype
    && Reflect.ownKeys(terms).length === terms.length + 1, 'INVALID_INPUT');
  query.terms = [];
  for (let i = 0; i < terms.length; i++) {
    const field = Object.getOwnPropertyDescriptor(terms, i);
    const term = field?.value;
    check(field?.enumerable && typeof term === 'string' && term.length <= 96
      && term.isWellFormed() && term.trim() && !term.includes('\0')
      && Buffer.byteLength(term) <= 96, 'INVALID_INPUT');
    query.terms.push(term);
  }
  if (Object.hasOwn(query, 'limit')) {
    check(Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= 50, 'INVALID_INPUT');
  }
  if (Object.hasOwn(query, 'cursor')) check(cursor(query.cursor), 'INVALID_INPUT');
  return query;
}

function published(record, pair) {
  const body = core.verifyPost(record);
  check(body.action === 'publish' && (pair === anyPair ? body.pair : body.pair === pair));
  check(body.expiresAt === null || body.expiresAt > Date.now());
  return body;
}

function verifyPeople(query, value, pair) {
  check(exact(value, ['scope', 'mode', 'requestId', 'records', 'cursor'])
    && value.mode === 'people' && value.requestId === query.requestId
    && Array.isArray(value.records) && value.records.length <= query.limit);
  const next = value.cursor;
  check(next === null || (cursor(next) && next !== query.cursor && [...next].length <= 256));
  const seen = new Set();
  let previous;
  for (const record of value.records) {
    const body = published(record, pair);
    const key = query.owner ? body.id + '\0' + (body.pair ?? '') : body.owner;
    const match = peopleMatch(body, query);
    check(match && !seen.has(key) && (!previous || match.rank <= previous.rank));
    if (query.owner && match.rank === previous?.rank) check(key > previous.key);
    seen.add(key);
    previous = { rank: match.rank, key };
  }
}

function verifyMeshPosts(input, value) {
  check(value.cursor === null || value.cursor !== input.cursor);
  const normalize = text => text.normalize('NFC').toLowerCase().normalize('NFC');
  const terms = input.terms.map(term => normalize(term.trim()));
  const seen = new Set();
  for (const record of value.records) {
    const body = published(record, anyPair);
    const key = [body.pair, body.owner, body.id].join('/');
    const fields = [body.text, ...body.keywords].map(normalize);
    check(!seen.has(key) && terms.every(term => fields.some(value => value.includes(term))));
    seen.add(key);
  }
}

function verifyResult(name, input, value, pair, people) {
  check(value.scope === 'local');
  let proofs;
  if (name === 'meshSearch' && input.display === 1) {
    proofs = value.proofs;
    check(Array.isArray(proofs) && Array.isArray(value.records) && proofs.length === value.records.length);
    // The gateway may omit a path per item. Only the host has the pins
    // required to authenticate individual paths, independently of this site.
    for (const proof of proofs) {
      check(proof === null || proof === false || (object(proof) && Buffer.byteLength(JSON.stringify(proof)) <= 6144));
    }
    const { proofs: ignored, ...page } = value;
    value = page;
  }
  if (people) {
    verifyPeople(people, value, pair);
  } else if (name === 'search' || name === 'meshSearch') {
    check(exact(value, ['scope', 'records', 'cursor']) && Array.isArray(value.records)
      && value.records.length <= (input.limit ?? 20) && (value.cursor === null || cursor(value.cursor)));
    if (name === 'meshSearch') {
      verifyMeshPosts(input, value);
    } else {
      for (const record of value.records) published(record, pair);
    }
  } else if (name === 'read' || name === 'readBatch') {
    verifyRead(input, value, pair, name === 'readBatch');
  } else {
    const { owner, id, action, version } = input.body;
    check(exact(value, ['scope', 'status', 'owner', 'id', 'version'])
      && value.owner === owner && value.id === id && value.version === version
      && value.status === (action === 'publish' ? 'stored' : 'withdrawn'));
  }
  return proofs ? { ...value, proofs } : value;
}

export function fresh(site) {
  const now = Date.now();
  return site && site.checked <= now && now < site.expiresAt && performance.now() < site.deadline;
}

export function actionBudget(deadline) {
  const now = performance.now();
  const end = Number.isFinite(deadline) ? deadline : now + timeout;
  check(end > now);
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), Math.ceil(end - now)).unref();
  return { signal: control.signal, end, [Symbol.dispose]() { clearTimeout(timer); } };
}

// Share only public metadata. A shorter caller must not cancel a longer one
// or leave a queued continuation that can send its query after expiry.
export function sharedRefresh(refresh) {
  let pending;
  function finish(error) {
    const { waiters, signal } = pending;
    pending = undefined;
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      if (signal.aborted || performance.now() >= entry.end) entry.reject(new Failure('UNAVAILABLE'));
      else if (error) entry.reject(error);
      else entry.resolve();
    }
    waiters.clear();
  }

  return function renew(deadline) {
    const now = performance.now();
    const timed = Number.isFinite(deadline);
    const end = timed ? deadline : now + timeout;
    check(end > now);
    if (!pending) {
      const control = new AbortController();
      pending = { control, signal: control.signal, waiters: new Set(), end, start: now };
    }
    const group = pending;
    check(!group.signal.aborted && group.end > now);
    // Direct callers can join a longer search, but cannot keep extending a
    // five-second public handshake merely by arriving at different times.
    const cap = timed ? group.start + maxFindMs : Math.max(group.end, group.start + timeout);
    const entry = { ...Promise.withResolvers(), end: Math.min(cap, end) };
    group.end = Math.max(group.end, entry.end);
    group.waiters.add(entry);
    entry.timer = setTimeout(() => {
      // The last caller holds its slot until the actual transport settles.
      if (group.waiters.size === 1) return group.control.abort();
      group.waiters.delete(entry);
      entry.reject(new Failure('UNAVAILABLE'));
    }, Math.ceil(entry.end - now)).unref();
    if (group.waiters.size === 1) refresh(group).then(() => finish(), finish);
    return entry.promise;
  };
}

async function channel(entry, kind) {
  const { node, path } = destination(entry);
  let site;
  let active = 0;
  let deposits = 0;

  const renew = sharedRefresh(async budget => {
    try {
      const next = await open(node, path, kind, budget);
      check(!budget.signal.aborted && performance.now() < budget.end);
      // A renewal can extend freshness, never change a confirmed destination.
      if (site) check(next.peer === site.peer && next.pair === site.pair);
      if (site?.card) {
        const prior = site.card.body;
        const current = next.card.body;
        check(current.key === prior.key && current.epoch === prior.epoch
          && current.at >= prior.at && next.mailKey === site.mailKey);
      }
      const checked = Date.now();
      const deadline = performance.now() + Math.min(300_000, next.expiresAt - checked);
      site = { ...next, checked, deadline };
      check(fresh(site));
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure('UNAVAILABLE');
    }
  });

  async function run(name, input, deadline) {
    check(active < 8, 'CAPACITY');
    active++;
    let deposit = false;
    try {
      const mail = name === 'mail' ? prepareMail(input, mailKey) : null;
      const { args, people } = mail ?? prepare(name, input, site.pair);
      if (mail?.action === 'put' || mail?.action === 'reserve') {
        check(deposits < 4, 'CAPACITY');
        deposits++;
        deposit = true;
      }
      if (!fresh(site)) await renew(deadline);
      check(fresh(site));
      if (mail) {
        check(mailKey === site.mailKey);
        using budget = actionBudget();
        const signed = await site.call(name, args, budget, mail.maxBytes);
        return checkedReceipt(signed, args, mailKey);
      }
      if (name === 'submit' && args.body.contact) {
        for (const target of args.body.contact.sites) {
          if (target.node === node) {
            check(mailKey === site.mailKey);
            check(target.key === mailKey, 'INVALID_RECORD');
          } else {
            check(target.node === site.peer, 'INVALID_RECORD');
          }
        }
      }
      const mesh = name === 'meshSearch';
      if (mesh && args.display === 1) check(display && site.display, 'UNSUPPORTED');
      if (people) {
        const expected = mesh ? meshEpoch : peopleEpoch;
        const current = mesh ? site.card.body.epoch : site.peopleEpoch;
        check(expected && current, 'UNSUPPORTED');
        const [epoch, issued] = people.requestId.split('.');
        const age = Date.now() - Number(issued);
        check(epoch === expected && epoch === current
          && age >= -30_000 && age < 120_000, 'INVALID_INPUT');
      }
      const batch = name === 'readBatch';
      if (batch) check(site.batchRead, 'UNSUPPORTED');
      const limit = batch ? args.keys.length : (name === 'search' || mesh ? (args.limit ?? 20) : 1);
      // MCP can return the same escaped record twice, as text and structured JSON.
      const maxBytes = Math.min(4 * 1024 * 1024, (32 + 84 * limit) * 1024);
      using budget = actionBudget(deadline);
      const result = await site.call(name, args, budget, maxBytes);
      if (mesh || batch) check(fresh(site));
      return verifyResult(name, args, result, mesh ? anyPair : site.pair, people);
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure('UNAVAILABLE');
    } finally {
      if (deposit) deposits--;
      active--;
    }
  }

  await renew();
  function timed(name, limit) {
    return withDeadline((input, deadline) => {
      const end = Number.isFinite(deadline) ? Math.min(deadline, performance.now() + limit) : Infinity;
      return run(name, input, end);
    });
  }
  // A reopened directory requires a new channel for people searches. Reads and
  // signed actions still use their original site and group after a refresh.
  const { peopleEpoch, mailKey, display } = site;
  const meshEpoch = site.card?.body.epoch;
  const result = {
    node,
    ...(peopleEpoch ? { peopleEpoch } : {}),
    ...(mailKey ? { mailKey, mail: input => run('mail', input) } : {}),
    ...(site.pair ? { peer: site.peer, pair: site.pair } : {}),
    ...(site.batchRead ? { readBatch: timed('readBatch', maxActionMs) } : {}),
    ...(meshEpoch ? { meshEpoch, meshSearch: timed('meshSearch', maxFindMs) } : {}),
    ...(display ? { display: 1 } : {}),
    search: timed('search', maxFindMs),
    read: timed('read', maxActionMs),
    submit: record => run('submit', record),
  };
  // A successful renewal updates the signed validity interval. Other
  // channels keep their original public shape even when the site has mesh.
  if (meshEpoch) Object.defineProperty(result, 'card', { enumerable: true, get: () => site.card });
  return Object.freeze(result);
}

export async function connect(entry) {
  return channel(entry, 'single');
}

export async function connectPairNode(entry) {
  return channel(entry, 'pair');
}

export async function connectMeshNode(entry) {
  return channel(entry, 'mesh');
}
