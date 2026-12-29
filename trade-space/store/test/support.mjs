import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateIdentity, sign } from '../../protocol/client.mjs';
import { verify } from '../../protocol/verify.mjs';
import { openStore } from '../index.mjs';

export const rules = 'trade-3.1';
export const invitation = { op: 'create', role: 'buyer', title: 'Translation', rules };
export const apply = (space, creator) => ({ op: 'request', space, creator: creator.address, rules });
export const admit = (space, peer) => ({ op: 'admit', space, candidate: peer.address });
export const history = (space, after = 0) => ({ op: 'history', space, after });
export const list = (after = '') => ({ op: 'list', after });
export const audit = (space, after = 0) => ({ op: 'audit', space, after });
export const receipt = (space, target) => ({ op: 'receipt', space, target });
export const grant = (space, agent, until = Date.now() + 60_000) =>
  ({ op: 'grant', space, agent: agent.address, until });
export const get = (space, file, version) => ({ op: 'get', space, file, version });
export const say = (space, text) => ({ op: 'say', space, text });

export async function fixture(t) {
  const [owner, peer, outsider, reviewer, agent] = await Promise.all(
    Array.from({ length: 5 }, generateIdentity));
  const dir = mkdtempSync(join(tmpdir(), 'trade-31-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = mode => openStore({ dir, reviewer: reviewer.address, mode });
  db = open('create');
  const { provider } = db;
  const prepare = (who, action, options) => sign(who, provider, action, options);
  const run = packet => db.execute(verify(packet, provider));
  const call = async (who, action, options) => run(await prepare(who, action, options));
  async function joinPair(role = 'buyer') {
    const { space } = await call(owner, { ...invitation, role });
    await call(peer, apply(space, owner));
    await call(owner, admit(space, peer));
    return space;
  }
  return {
    owner, peer, outsider, agent, reviewer, dir, provider, call, prepare, run, joinPair,
    close() { db.close(); },
    reopen() {
      db.close();
      db = open('existing');
      return db.provider;
    },
  };
}
