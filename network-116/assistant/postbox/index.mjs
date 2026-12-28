// Assistant capability. No public-key discovery, background sending or fallback.
import { isDeepStrictEqual, types } from 'node:util';
import {
  checkPacket, checkRoute, hashMail, openLetter, sealLetter, verifyLetter,
} from '../../core/mail.mjs';
import { pairId, verifyPost } from '../../core/index.mjs';
import { encode, ensure, origin } from '../host/store.mjs';
import { allowsKnownPost } from '../publisher/journal.mjs';
import { openLocal, retention } from './store.mjs';
import {
  cleanSite, connectSites, covered, deliver, fresh, pullSite, reserveSite, sameSite, validateGrants,
} from './transport.mjs';

const bindings = new WeakMap();
const codes = new Set(['INVALID_INPUT', 'INVALID_RECORD', 'CONFLICT', 'CAPACITY', 'UNSUPPORTED']);

function failed(error) {
  const code = codes.has(error?.code) ? error.code : 'UNAVAILABLE';
  throw Object.assign(new Error(code), { code });
}

// Publisher checks the live local capability, never a caller-supplied flag.
export function ownsRoute(host, route) {
  for (const owns of bindings.get(host) ?? []) if (owns(route)) return true;
  return false;
}

function authorized(grants, sites) {
  return sites.filter(site => grants.some(grant => sameSite(grant, site)));
}

function merge(keys, state, accepted, route) {
  const { grants } = validateGrants(keys, state);
  for (const grant of accepted) {
    const prior = grants.findIndex(old => sameSite(old, grant));
    if (prior < 0) {
      ensure(grants.length < 2 && !grants.some(old =>
        old.node === grant.node || old.key === grant.key), 'CONFLICT');
      grants.push(grant);
    } else if (grants[prior].request.body.until < grant.request.body.until) {
      grants[prior] = grant;
    }
  }
  return validateGrants(keys, { grants, route });
}

function attach(store, host, sites) {
  const { keys } = store;
  const { owner, box, x } = keys;
  let closed = false;
  let operations = 0;
  function check() {
    ensure(!closed);
    const identity = host.identity();
    ensure(identity?.state === 'ready' && identity.owner === owner);
  }
  function local(action) {
    try {
      check();
      return action();
    } catch (error) {
      failed(error);
    }
  }
  async function remote(action) {
    try {
      check();
      ensure(operations < 8, 'CAPACITY');
      operations++;
      try {
        const result = await action();
        check();
        return result;
      } finally {
        operations--;
      }
    } catch (error) {
      failed(error);
    }
  }

  function leases() {
    return validateGrants(keys, store.leases());
  }
  leases();

  function owns(route) {
    try {
      check();
      const checked = checkRoute(route);
      return checked.sites.every(site => !sites.some(s => s.node === site.node && s.key !== site.key))
        && covered(keys, leases().grants, checked);
    } catch {
      return false;
    }
  }

  function allowsPost(record, local) {
    let target;
    let candidate;
    try {
      const { node, peer, pair } = local;
      if (!origin(node) || (pair === undefined ? peer !== undefined : pairId(node, peer) !== pair)) {
        return false;
      }
      const body = verifyPost(record);
      const now = Date.now();
      if (body.owner !== owner || body.action !== 'publish' || body.pair !== pair || !body.contact
          || body.contact.until <= now || (body.expiresAt !== null && body.expiresAt <= now)
          || body.contact.sites.some(s => s.node !== node && s.node !== peer)) return false;
      target = { node, peer, pair };
      candidate = { body, signature: record.signature };
    } catch {
      return false;
    }
    try {
      check();
      return allowsKnownPost(host, target, candidate);
    } catch {
      ensure(false, 'UNAVAILABLE');
    }
  }

  async function reserve(until) {
    ensure(Number.isSafeInteger(until) && until > Date.now(), 'INVALID_INPUT');
    const { grants } = leases();
    const allowed = sites.filter(site => grants.some(g => sameSite(g, site))
      || (grants.length < 2 && !grants.some(g => g.node === site.node || g.key === site.key)));
    ensure(allowed.length, 'CONFLICT');
    const accepted = (await Promise.all(allowed.map(site => reserveSite(keys, site, until))))
      .filter(Boolean);
    check();
    ensure(accepted.length && until > Date.now());
    const route = checkRoute({
      v: 1, box, x, until, sites: accepted.map(({ node, key }) => ({ node, key })),
    });
    store.update(state => merge(keys, state, accepted, route));
    return route;
  }

  function prepare(input, destination) {
    const route = checkRoute(destination);
    ensure(route.until > Date.now() && authorized(route.sites, sites).length, 'INVALID_INPUT');
    const body = JSON.parse(encode(input, 64 * 1024));
    ensure(body.from === owner && fresh(body.at) && body.until > Date.now()
      && body.until <= route.until && owns(body.reply) && body.until <= body.reply.until,
      'INVALID_RECORD');
    const signed = host.signLetter(structuredClone(body));
    ensure(isDeepStrictEqual(verifyLetter(signed), body), 'INVALID_RECORD');
    return sealLetter(signed, route);
  }

  function open(input) {
    const packet = checkPacket(input);
    ensure(packet.box === box && packet.at + retention > Date.now(), 'INVALID_RECORD');
    const { body } = openLetter(packet, keys.opener);
    ensure(body.to === owner, 'INVALID_RECORD');
    return body;
  }

  function submit(input, destination, put) {
    const packet = checkPacket(input);
    const route = checkRoute(destination);
    ensure(packet.box === route.box, 'INVALID_INPUT');
    if (put) ensure(route.until > Date.now() && fresh(packet.at), 'INVALID_RECORD');
    return deliver(authorized(route.sites, sites), packet, put);
  }

  async function pull() {
    const { grants } = leases();
    const selected = authorized(grants, sites);
    const results = await Promise.all(selected.map(async site => {
      await cleanSite(store, site);
      check();
      return pullSite(keys, site);
    }));
    const unique = new Map();
    for (const packets of results) {
      for (const packet of packets ?? []) unique.set(packet.mid + hashMail(packet), packet);
    }
    return {
      packets: [...unique.values()], available: results.filter(Boolean).length,
      total: grants.length || sites.length,
    };
  }

  async function ack(input, discard) {
    const packet = checkPacket(input);
    ensure(packet.box === box && typeof discard === 'boolean', 'INVALID_INPUT');
    const { grants } = leases();
    ensure(grants.length, 'INVALID_INPUT');
    const item = { mid: packet.mid, digest: hashMail(packet), at: packet.at };
    store.queue(grants, item, discard);
    const results = await Promise.all(authorized(grants, sites).map(site => cleanSite(store, site, item)));
    return { available: results.filter(Boolean).length, total: grants.length };
  }

  const proofs = bindings.get(host) ?? new Set();
  proofs.add(owns);
  bindings.set(host, proofs);
  return Object.freeze({
    owner, owns, allowsPost,
    route: () => local(() => {
      const { route } = leases();
      return route?.until > Date.now() && owns(route) ? route : null;
    }),
    reserve: until => remote(() => reserve(until)),
    prepare: (body, route) => local(() => prepare(body, route)),
    open: packet => local(() => open(packet)),
    send: (packet, route) => remote(() => submit(packet, route, true)),
    status: (packet, route) => remote(() => submit(packet, route, false)),
    pull: () => remote(pull),
    ack: (packet, discard = false) => remote(() => ack(packet, discard)),
    get: id => local(() => store.get(id)),
    put: (id, revision, value) => local(() => store.put(id, revision, value)),
    list: () => local(store.list),
    close() {
      if (closed) return;
      closed = true;
      proofs.delete(owns);
      for (const site of sites) site.stop();
      keys.signer = keys.opener = null;
      store.close();
    },
  });
}

export function openPostbox(options) {
  let store;
  try {
    ensure(options && typeof options === 'object' && !types.isProxy(options), 'INVALID_INPUT');
    const field = key => Object.getOwnPropertyDescriptor(options, key)?.value;
    const host = field('host');
    const path = field('path');
    const channels = field('channels');
    const create = Object.hasOwn(options, 'create') ? field('create') : false;
    ensure(typeof create === 'boolean' && typeof host?.identity === 'function'
      && typeof host.signLetter === 'function' && (!create || typeof host.ensureOwner === 'function'),
      'INVALID_INPUT');
    const sites = connectSites(channels);
    store = openLocal(path, create, host);
    return attach(store, host, sites);
  } catch (error) {
    store?.close();
    failed(error);
  }
}
