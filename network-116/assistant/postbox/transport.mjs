// Never create connections from route data. A site must match both parts
// of a channel already authorized by the assistant.
import { isOwner, pairId } from '../../core/index.mjs';
import {
  checkPacket, checkRoute, hashMail, mailId, signControl, verifyControl, verifyReceipt,
} from '../../core/mail.mjs';
import { ensure, origin } from '../host/store.mjs';
import { retention } from './store.mjs';

const past = 120_000;
const future = 30_000;
const timeout = 5_000;
const maxConcurrent = 8;

export function sameSite(a, b) {
  return a.node === b.node && a.key === b.key;
}

export function fresh(at, now = Date.now()) {
  return at >= now - past && at <= now + future;
}

function exact(value, keys) {
  return Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

function endpoint(channel) {
  const { node, mailKey: key, mail, peer, pair } = channel;
  ensure(origin(node), 'INVALID_INPUT');
  ensure(isOwner(key) && typeof mail === 'function', 'UNSUPPORTED');
  if (peer !== undefined || pair !== undefined) ensure(pairId(node, peer) === pair, 'INVALID_INPUT');
  let stopped = false;
  const pinned = () => !stopped && channel.node === node && channel.mailKey === key && channel.mail === mail
    && channel.peer === peer && channel.pair === pair;
  let active = 0;
  async function request(input, verify) {
    if (!pinned() || active >= maxConcurrent) return null;
    let timer;
    try {
      const expected = hashMail(input);
      active++;
      // A timed-out adapter still occupies its slot until its call settles.
      const action = Promise.resolve().then(() => {
        ensure(pinned());
        return mail.call(channel, structuredClone(input));
      }).finally(() => { active--; });
      const signed = await Promise.race([action, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeout);
      })]);
      if (!signed || !pinned()) return null;
      const body = verifyReceipt(signed, key);
      ensure(body.request === expected && fresh(body.at));
      if (input.body) ensure(fresh(input.body.at, body.at));
      return verify(body.result, { body, signature: signed.signature });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return { node, key, peer, request, stop() { stopped = true; } };
}

export function connectSites(channels) {
  ensure(Array.isArray(channels) && channels.length >= 1 && channels.length <= 2, 'INVALID_INPUT');
  const sites = channels.map(endpoint);
  if (sites.length === 2) {
    const [a, b] = sites;
    ensure(a.key !== b.key && a.node !== b.node && (!a.peer || a.peer === b.node)
      && (!b.peer || b.peer === a.node), 'INVALID_INPUT');
  }
  return sites;
}

export function control(keys, site, action, detail = {}) {
  return signControl({
    action, box: keys.box, key: site.key, nonce: mailId(), at: Date.now(), ...detail,
  }, keys.signer);
}

function reserved(result, body) {
  ensure(exact(result, ['state', 'box', 'x', 'until']) && result.state === 'reserved'
    && result.box === body.box && result.x === body.x && result.until === body.until);
}

export function validateGrants(keys, state) {
  const { grants, route } = state;
  ensure(Array.isArray(grants) && grants.length <= 2);
  if (!grants.length) {
    ensure(route === null);
    return state;
  }
  const sites = grants.map(({ node, key, request, receipt }) => {
    const body = verifyControl(request);
    ensure(body.action === 'reserve' && body.box === keys.box && body.x === keys.x && body.key === key);
    const signed = verifyReceipt(receipt, key);
    ensure(signed.request === hashMail(request) && fresh(body.at, signed.at));
    reserved(signed.result, body);
    return { node, key };
  });
  checkRoute({ v: 1, box: keys.box, x: keys.x, sites, until: 1 });
  ensure(covered(keys, grants, checkRoute(route)));
  return state;
}

export function covered(keys, grants, route) {
  return route.box === keys.box && route.x === keys.x && route.sites.every(site =>
    grants.some(grant => sameSite(grant, site) && grant.request.body.until >= route.until));
}

export function reserveSite(keys, site, until) {
  const request = control(keys, site, 'reserve', { x: keys.x, until });
  return site.request(request, (result, receipt) => {
    reserved(result, request.body);
    ensure(fresh(request.body.at, receipt.body.at) && until > Date.now());
    return { node: site.node, key: site.key, request, receipt };
  });
}

export function pullSite(keys, site) {
  const request = control(keys, site, 'pull');
  return site.request(request, result => {
    ensure(exact(result, ['state', 'packets']) && result.state === 'items'
      && Array.isArray(result.packets) && result.packets.length <= 8);
    const packets = result.packets.map(checkPacket);
    ensure(new Set(packets.map(p => p.mid)).size === packets.length);
    const now = Date.now();
    ensure(packets.every(p => p.box === keys.box && p.at <= now + future && p.at + retention > now));
    return packets;
  });
}

function disposition(result, box, item, key) {
  ensure(exact(result, ['state', 'box', 'mid', 'digest', 'until', 'proof'])
    && result.box === box && result.mid === item.mid && result.digest === item.digest);
  const { until, proof, state } = result;
  if (state === 'missing') {
    ensure(until === null && proof === null);
    return state;
  }
  ensure(until === item.at + retention && until > Date.now() && item.at <= Date.now() + future);
  if (state === 'taken') {
    // A service signature alone cannot prove anyone fetched the message.
    const ack = verifyControl(proof);
    ensure(ack.action === 'ack' && ack.key === key && ack.box === box && ack.mid === item.mid
      && ack.digest === item.digest && ack.at >= item.at - past - future
      && ack.at < until + future && ack.at <= Date.now() + future);
  } else {
    ensure((state === 'stored' || state === 'discarded') && proof === null);
  }
  return state;
}

export async function deliver(sites, packet, put) {
  const { box, mid, at } = packet;
  const digest = hashMail(packet);
  const request = put ? { action: 'put', packet } : { action: 'status', box, mid, digest };
  const states = await Promise.all(sites.map(site => site.request(request, result =>
    disposition(result, box, { mid, digest, at }, site.key))));
  const copies = states.filter(s => s === 'stored' || s === 'taken').length;
  return { status: states.includes('taken') ? 'taken' : copies ? 'stored' : 'unknown', copies };
}

export async function cleanSite(store, site, item) {
  const { keys } = store;
  const jobs = store.pending(site, item);
  const results = await Promise.all(jobs.map(async job => {
    const action = job.discard ? 'discard' : 'ack';
    const request = control(keys, site, action, { mid: job.mid, digest: job.digest });
    const state = await site.request(request, result => disposition(result, keys.box, job, site.key));
    // A missing packet can still arrive during the original acceptance window.
    if (state === 'taken' || state === 'discarded'
        || (state === 'missing' && Date.now() > job.at + past + future)) {
      store.finish(site, job);
    }
    return state === (job.discard ? 'discarded' : 'taken');
  }));
  return results.length > 0 && results.every(Boolean);
}
