// Optional boundary run. Fill the ordinary log through real signed loopback requests.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../../gateway/index.mjs';
import { sign } from '../../protocol/client.mjs';
import { identityAt } from '../files.mjs';
import { commands } from './host.mjs';

using temp = mkdtempDisposableSync(join(tmpdir(), 'trade-headroom-'));
const { key, client, dir } = commands(temp.path);
const [buyer, seller, reviewer, arbitrator] = await Promise.all(['buyer', 'seller', 'review', 'judge'].map(key));
const identity = identityAt(join(dir, 'buyer'));
const rules = 'trade-3.5';
const config = { dir: join(dir, 'orders'), escrowDir: join(dir, 'ledger'), reviewer, arbitrator, rules };
for (const path of [config.dir, config.escrowDir]) mkdirSync(path, { mode: 0o700 });
let site = await start({ ...config, mode: 'create' });
try {
  for (const last of [4094, 4093]) {
    const buy = client(site, 'buyer', 'mcp');
    const sell = client(site, 'seller');
    const { space } = (await buy(['action'], { op: 'create', rules, title: 'New revision', role: 'buyer' })).result;
    await sell(['action'], { op: 'request', space, creator: buyer, rules });
    await buy(['action'], { op: 'admit', space, candidate: seller });
    const offer = await sell(['action'], { op: 'offer', space, base: 0, terms: 'Supply one new revision',
      files: [], plan: 'standard', amount: 10000, currency: 'USD', payment: 'bank', payout: 'bank',
      escrowBps: 5000, platformBps: 5000 });
    const agreement = offer.deal.offer.agreement;
    const approve = { op: 'approve', space, agreement };
    await sell(['action'], approve);
    const approved = await buy(['action'], approve);
    for (let seq = approved.result.seq + 1; seq <= last; seq++) {
      const packet = await sign(identity, site.provider, { op: 'say', space, text: 'Context' });
      const reply = await fetch(site.origin + '/v1/action', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(packet),
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      const data = await reply.json();
      assert.ok(data.ok && data.result.seq === seq);
    }
    const current = ['current', '--space', space];
    const { result, guidance } = await buy(current);
    assert.equal(result.recent.capacity.eventsLeft, 4096 - last);
    assert.equal(result.recent.capacity.canFund, last === 4093);
    assert.equal(guidance.next.includes('fund'), last === 4093);
    const fund = { op: 'fund', space, agreement, amount: 10200, currency: 'USD', payee: seller };
    if (last === 4094) {
      await buy(['action'], fund, 'LIMIT');
      const after = (await buy(current)).result;
      assert.ok(!after.deal.funding && !after.deal.pending && !after.recent.capacity.reserved);
      assert.equal(after.recent.events.at(-1).seq, last);
      continue;
    }
    const covered = await buy(['action'], fund);
    assert.equal(covered.deal.phase, 'funded');
    await site.close();
    site = await start({ ...config, mode: 'existing' });
    const reopened = client(site, 'seller');
    const held = (await reopened(current)).result;
    assert.ok(held.recent.capacity.reserved);
    assert.equal(held.recent.capacity.eventsLeft, 1);
    await reopened(['action'], { op: 'say', space, text: 'Context' }, 'LIMIT');
    writeFileSync(join(dir, 'revision.bin'), Buffer.alloc(1024 * 1024, 7), { mode: 0o600 });
    const revision = await reopened(['upload', '--space', space, '--input', 'revision.bin']);
    assert.equal(revision.result.seq, 4096);
    const end = (await reopened(current)).result.recent.capacity;
    assert.ok(!end.reserved && end.eventsLeft === 0);
  }
  console.log(JSON.stringify({ fundingRefusedAt: 4094, fundingAllowedAt: 4093, protectedUploadBytes: 1048576 }));
} finally {
  await site.close();
}
