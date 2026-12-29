import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, newId, sign } from '../../protocol/client.mjs';
import { verify } from '../../protocol/verify.mjs';
import { openStore } from '../index.mjs';
import { admit, invitation } from './support.mjs';

export const rules = 'trade-3.2';
export const offer = space => ({
  op: 'offer', space, terms: 'Translate the garden guide.', files: [], base: 0,
  amount: 100000, currency: 'USD', plan: 'standard', payment: 'bank', payout: 'bank',
  escrowBps: 5000, platformBps: 5000,
});
export const deal = space => ({ op: 'deal', space });
export function upload(space, text, file = newId(), base = 0) {
  return { op: 'put', space, file, base, name: 'document.txt', content: Buffer.from(text).toString('base64') };
}
export const ref = ({ file, version, digest }) => ({ file, version, digest });

export async function simulated(t, { disputes = false, single = false } = {}) {
  const [buyer, seller, agent, reviewer, other] = await Promise.all(Array.from({ length: 5 }, generateIdentity));
  const arbitrator = disputes || single ? await generateIdentity() : undefined;
  const selected = single ? 'trade-3.5' : disputes ? 'trade-3.3' : rules;
  const root = mkdtempSync(join(tmpdir(), single ? 'trade-35-' : disputes ? 'trade-33-' : 'trade-32-'));
  const config = {
    dir: join(root, 'trade #1'), escrowDir: join(root, 'institution'), reviewer: reviewer.address,
    ...(single ? { rules: selected } : {}),
    ...(arbitrator ? { arbitrator: arbitrator.address } : {}),
  };
  let store;
  t.after(() => {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });
  store = openStore({ ...config, mode: 'create' });
  const { provider, ledger } = store;
  function reopen() {
    store.close();
    store = openStore({ ...config, mode: 'existing' });
    assert.ok(store.provider === provider && store.ledger === ledger && store.arbitrator === arbitrator?.address);
  }
  const prepare = (identity, action, options) => sign(identity, provider, action, options);
  const run = packet => store.execute(verify(packet, provider));
  const call = async (who, action, options) => run(await prepare(who, action, options));
  async function room(role = 'buyer') {
    const [creator, peer] = role === 'buyer' ? [buyer, seller] : [seller, buyer];
    const { space } = await call(creator, { ...invitation, rules: selected, role });
    await call(peer, { op: 'request', creator: creator.address, space, rules: selected });
    await call(creator, admit(space, peer));
    return space;
  }
  async function approved(role = 'buyer', changes = {}) {
    const space = await room(role);
    const action = { ...offer(space), ...changes };
    await call(seller, action);
    const { offer: { agreement, quote } } = await call(buyer, deal(space));
    const basis = { space, agreement };
    for (const person of [buyer, seller]) await call(person, { op: 'approve', ...basis });
    const fund = { op: 'fund', ...basis, amount: quote.buyerTotal, currency: action.currency, payee: seller.address };
    return { space, basis, fund, quote };
  }
  return {
    root, config, provider, ledger, buyer, seller, agent, other, reviewer, arbitrator,
    close: () => store.close(), reopen, call, run, prepare, room, approved,
  };
}
