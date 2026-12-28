// The only path from a paired origin to the reader's index is A -> C -> D.
// Keep the loopback origins alive across actual server process restarts.
import { dirname, join } from 'node:path';
import { database } from './runtime.mjs';
import { openRelay } from './relay.mjs';

export async function meshNetwork(t, kit, { mail = false, privateText } = {}) {
  const relays = [];
  for (let i = 0; i < 4; i++) relays.push(await openRelay(t, { privateText }));
  const [a, b, c, d] = relays;

  function site(name, relay, peer, neighbor) {
    const db = database(kit, name);
    const args = ['--origin', relay.url, '--mesh', join(dirname(db), 'mesh.sqlite')];
    if (peer) args.push('--peer', peer.url);
    if (neighbor) args.push('--neighbor', neighbor.url);
    if (mail && peer) args.push('--mail', join(dirname(db), 'mail.sqlite'));
    let server;
    return {
      ...relay,
      async start() {
        if (server) throw new Error('Site already running');
        server = await kit.start(t, db, ...args);
        relay.routeTo(server.url);
        relay.offline(false);
      },
      async stop() {
        if (!server) return;
        relay.offline(true);
        const previous = server;
        server = undefined;
        await previous.stop();
      },
    };
  }

  const sites = [site('a', a, b), site('b', b, a), site('c', c, null, a), site('d', d, null, c)];
  const started = performance.now();
  for (const node of sites) await node.start();
  return {
    sites, servicesMs: performance.now() - started,
    origins: sites.map(node => node.url),
    async [Symbol.asyncDispose]() {
      const results = await Promise.allSettled(sites.map(node => node.stop()));
      const error = results.find(outcome => outcome.status === 'rejected');
      if (error) throw error.reason;
    },
  };
}
