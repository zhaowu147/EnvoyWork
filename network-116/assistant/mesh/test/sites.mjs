import { once } from 'node:events';
import { createServer } from 'node:http';
import { createOwner, pairId, signPost } from '../../../core/index.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { openMeshIndex } from '../../../directory/mesh.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';

const host = '127.0.0.1';
export const permitted = { allowNode: async node => new URL(node).hostname === host };
export const unavailable = { code: 'UNAVAILABLE' };
export const query = { must: [['民宿', '民泊'], ['中日双语']] };
export const terms = { terms: ['京都', '中日双语'] };

// Reserve ephemeral ports so reciprocal origins are known before opening
// independent stores. No service starts with a preloaded search result.
export async function sites(t, layout) {
  const sites = [];
  t.after(async () => {
    for (const site of sites) {
      await site.stop();
      site.directory?.close();
      site.index?.close();
      site.mailbox?.close();
    }
  });
  for (const options of layout) {
    const server = createServer();
    server.listen(0, host);
    await once(server, 'listening');
    const port = server.address().port;
    sites.push({
      ...options, server, port, node: 'http://' + host + ':' + port,
      requests: 0, searches: 0, localSearches: 0, reads: 0, submissions: 0,
      async stop() {
        if (!this.server.listening) return;
        this.server.closeAllConnections();
        await new Promise(resolve => this.server.close(resolve));
      },
    });
  }
  for (const site of sites) {
    const peer = sites[site.peer]?.node;
    site.pair = peer && pairId(site.node, peer);
    const neighbors = (site.neighbors ?? []).map(i => sites[i].node);
    site.restart = async ({ replaceKey, resetDirectory, pauseMail, replaceMail } = {}) => {
      await site.stop();
      if (replaceKey) {
        site.index.close();
        site.index = null;
      }
      if (resetDirectory) {
        site.directory.close();
        site.directory = null;
      }
      if (replaceMail) {
        site.mailbox?.close();
        site.mailbox = null;
      }
      site.directory ??= openDirectory({ path: ':memory:', pair: site.pair });
      site.index ??= openMeshIndex({ path: ':memory:' });
      if (site.mail) site.mailbox ??= openMailbox({ path: ':memory:' });
      const directory = {
        ...site.directory,
        search(input) { site.localSearches++; return site.directory.search(input); },
        read(input) { site.reads++; return site.directory.read(input); },
        submit(input) { site.submissions++; return site.directory.submit(input); },
      };
      const index = {
        ...site.index,
        search(input) { site.searches++; return site.index.search(input); },
      };
      site.server = createGateway({
        directory, origin: site.node, peer, mailbox: pauseMail ? undefined : site.mailbox,
        mesh: { index, neighbors }, batchRead: site.batchRead ?? false,
        ...(site.display ? { display: record => site.display(record) } : {}),
      });
      site.server.prependListener('request', () => site.requests++);
      site.server.listen(site.port, host);
      await once(site.server, 'listening');
    };
    await site.restart();
  }
  return sites;
}

export function post(site, author = createOwner(), fields = {}) {
  return signPost({
    action: 'publish', pair: site.pair, owner: author.owner, id: 'kyoto', version: 1,
    text: '京都民宿 中日双语', keywords: ['民泊運営'], contact: false, audience: 'public', expiresAt: null,
    ...fields,
  }, author.privateKey);
}
