import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairId } from '../../../core/index.mjs';
import { hashMail } from '../../../core/mail.mjs';
import { openDirectory } from '../../../directory/index.mjs';
import { openMailbox } from '../../../mailbox/index.mjs';
import { createGateway } from '../../../gateway/index.mjs';
import { connect } from '../../connection/index.mjs';
import { openHost } from '../../host/index.mjs';
import { openPostbox } from '../../postbox/index.mjs';
import { createChat } from '../index.mjs';

export const allow = async () => true;
export const conflict = { code: 'CONFLICT' };

export async function fixture(t, entry) {
  const folder = mkdtempSync(join(tmpdir(), 'ew116-chat-'));
  const handles = [];
  const register = handle => { handles.push(handle); return handle; };
  let gateway;
  t.after(async () => {
    if (gateway) {
      gateway.closeAllConnections();
      await new Promise(resolve => gateway.close(resolve));
    }
    for (const handle of handles.reverse()) handle.close();
    rmSync(folder, { force: true, recursive: true });
  });
  const until = Date.now() + 600_000;
  const nodes = ['http://127.0.0.1:51822', 'http://127.0.0.1:51823'];
  const pair = entry ? undefined : pairId(...nodes);
  const flags = [];
  const channels = [];
  const directories = [];
  for (let i = 0; i < (entry ? 1 : 2); i++) {
    const directory = register(openDirectory({ path: ':memory:', pair }));
    directories.push(directory);
    const mailbox = register(openMailbox({ path: ':memory:' }));
    if (entry) {
      gateway = createGateway({ directory, mailbox });
      gateway.listen(0, '127.0.0.1');
      await once(gateway, 'listening');
      channels.push(await connect('http://127.0.0.1:' + gateway.address().port + entry));
      continue;
    }
    // Two real independent stores. The transport adapter only introduces
    // controlled outages or lost replies, without recording private inputs.
    const flag = { puts: [], offline: false, lose: null, readDown: false, skip: null };
    flags.push(flag);
    channels.push({
      node: nodes[i], peer: nodes[1 - i], pair, mailKey: mailbox.key,
      read(key) {
        if (flag.offline || flag.readDown) throw new Error('offline');
        return { scope: 'local', ...directory.read(key) };
      },
      submit(record) {
        if (flag.offline) throw new Error('offline');
        return { scope: 'local', ...directory.submit(record) };
      },
      mail(input) {
        const action = input.action ?? input.body.action;
        if (action === 'put') flag.puts.push(hashMail(input.packet));
        if (flag.offline || flag.skip === action) throw new Error('offline');
        const result = mailbox.handle(input, 'loopback');
        if (action === flag.lose) throw new Error('reply lost');
        return result;
      },
    });
  }

  function user(name) {
    const hostPath = join(folder, name + '-host');
    const path = join(folder, name + '-office');
    let host, office, sources;
    function open(create, selected) {
      host = register(openHost({ path: hostPath, create }));
      office = register(openPostbox({ path, host, channels: selected, create }));
      sources = { local: selected[0], remote: selected[1] };
    }
    open(true, channels);
    return {
      get office() { return office; },
      get host() { return host; },
      chat: (authorize = allow, extra = {}) => createChat({ office, ...sources, authorize, ...extra }),
      close() { office.close(); host.close(); },
      reopen(selected = channels) { this.close(); open(false, selected); },
    };
  }
  const a = user('a');
  const b = user('b');
  await a.office.reserve(until);
  const contact = await b.office.reserve(until);
  async function publish(version = 1, override = {}) {
    const owner = b.office.owner;
    const body = {
      action: 'publish', owner, id: 'kyoto', version, ...(pair ? { pair } : {}),
      audience: 'public', expiresAt: null, text: '京都民宿 中日双语', keywords: [], contact, ...override,
    };
    const record = b.host.sign(body);
    if (pair) for (const directory of directories) directory.submit(record);
    else await channels[0].submit(record);
    return record;
  }
  const record = await publish();
  const ask = { record, scope: '入住指南中译日', text: '周五前能否翻完 800 字？', until: until - 1_000 };
  const accept = thread => ({ thread, text: '可以，限本份入住指南。', until: until - 10_000 });
  return { a, b, user, ask, accept, channels, flags, publish, directories, record, until };
}
