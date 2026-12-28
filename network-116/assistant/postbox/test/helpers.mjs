import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairId } from '../../../core/index.mjs';
import { mailId } from '../../../core/mail.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { openHost } from '../../host/index.mjs';
import { openPostbox } from '../index.mjs';

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ew116-office-'));
  const opened = [];
  const until = Date.now() + 600_000;
  t.after(() => {
    for (const handle of opened.reverse()) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const nodes = ['https://east.test', 'https://west.test'];
  const pair = pairId(...nodes);
  const sites = nodes.map((node, i) => {
    const mailbox = openMailbox({ path: ':memory:' });
    opened.push(mailbox);
    const flags = { calls: [], offline: false, drop: false };
    const channel = {
      node, pair, peer: nodes[1 - i], mailKey: mailbox.key,
      async mail(input) {
        flags.calls.push(input.body?.action ?? input.action);
        if (flags.offline) throw new Error('offline');
        const receipt = mailbox.handle(input, 'local-test');
        if (flags.drop) throw new Error('lost');
        return receipt;
      },
    };
    return { channel, flags };
  });
  const channels = sites.map(site => site.channel);
  function user(label, selected = channels) {
    const hostPath = join(dir, label + '-host');
    const path = join(dir, label + '-office');
    let host = openHost({ path: hostPath, create: true });
    opened.push(host);
    function open(create, channels) {
      const office = openPostbox({ path, host, channels, create });
      opened.push(office);
      return office;
    }
    let office = open(true, selected);
    return {
      path, hostPath,
      get host() { return host; },
      get office() { return office; },
      another: () => open(false, selected),
      reopen(channels = selected) {
        office.close();
        host.close();
        host = openHost({ path: hostPath });
        opened.push(host);
        office = open(false, channels);
        return office;
      },
    };
  }
  return { user, sites, channels, until, pair, dir };
}

export async function correspondents(t, count = 2) {
  const f = fixture(t);
  const channels = f.channels.slice(0, count);
  const a = f.user('first', channels);
  const b = f.user('second', channels);
  const reply = await a.office.reserve(f.until);
  const route = await b.office.reserve(f.until);
  const post = b.host.sign({
    action: 'publish', id: 'test', owner: b.office.owner, version: 1,
    text: 'synthetic', keywords: [], expiresAt: null, contact: route, audience: 'public',
    ...(count === 2 && { pair: f.pair }),
  });
  const basis = { owner: b.office.owner, id: 'test', version: 1, signature: post.signature };
  function letter() {
    return {
      kind: 'ask', from: a.office.owner, to: b.office.owner, at: Date.now(),
      mid: mailId(), thread: mailId(), basis, scope: 'sample', text: 'synthetic letter',
      reply, until: f.until,
    };
  }
  return { ...f, a, b, reply, route, letter };
}
