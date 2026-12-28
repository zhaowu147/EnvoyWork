// The G8 tracker observes Node HTTP starts and response lengths per find,
// even when a mixed control and normal page are active at the same time.
import { isDeepStrictEqual as same } from 'node:util';
import { traffic, tracker } from '../group-load/pages.mjs';

export const errors = [
  'badRecord', 'knownWithdrawal', 'healthyLoss', 'falseComplete',
  'badOrder', 'badEvidence', 'badWire', 'badResult',
];

function timely(proof, now) {
  return proof && Number.isSafeInteger(proof.at) && proof.at <= now + 2000
    && proof.until === proof.at + 30_000 && proof.until > now
    && Number.isSafeInteger(proof.tip) && proof.tip > 0;
}

export function inspect(page, block, wire, index, now = Date.now()) {
  const { expected, mixed } = block;
  const { status, records, evidence, code } = page;
  const [a, b] = wire.groups;
  const bad = new Set();
  if (page.node !== index || page.scope !== 'mesh' || page.coverage !== 'local'
      || page.cursor !== null || !Array.isArray(records) || !Array.isArray(evidence)
      || evidence.length !== records.length || records.length > 5) return ['badResult'];

  const seen = new Set();
  let last = -1;
  for (const [i, record] of records.entries()) {
    const offset = expected.findIndex(item => same(item, record));
    if (offset < 0 || seen.has(offset)) {
      bad.add('badRecord');
      continue;
    }
    if (mixed && offset === 0) bad.add('knownWithdrawal');
    if (offset <= last) bad.add('badOrder');
    last = offset;
    seen.add(offset);
    const group = mixed && offset >= 2 ? b : a;
    const item = evidence[i];
    if (!item || item.witnessed !== undefined || item.rank !== 1 + 9 * (4 - offset)) {
      bad.add('badEvidence');
    } else if (item.display === undefined) {
      group.live++;
    } else if (timely(item.display, now)) {
      group.proved++;
    } else bad.add('badEvidence');
  }

  if (mixed && (b.proved !== 3 || b.a || b.b)) bad.add('healthyLoss');
  if (b.a || b.b || a.a > (mixed ? 1 : 5) || a.b > (mixed ? 1 : 5)
      || a.live > Math.min(a.a, a.b) || wire.witness || wire.unexpected || wire.searches > 1) {
    bad.add('badWire');
  }
  if (status === 'found' && (mixed || seen.size !== 5 || page.incomplete || code)) bad.add('falseComplete');
  if (status === 'found' && (a.a !== a.live || a.b !== a.live)) bad.add('badWire');
  if (status === 'partial' && (records.length === 5 || page.incomplete !== true)) bad.add('badResult');
  if (status === 'found' || status === 'partial') {
    if (wire.searches !== 1 || !wire.searchBytes) bad.add('badWire');
  } else if (!['unavailable', 'capacity', 'unsupported'].includes(status) || records.length) {
    bad.add('badResult');
  }
  return [...bad];
}

export function preparePages(stack, sites, samples, readers) {
  const query = tracker(stack, sites);
  // Supply four real preference groups. The five distinct scores remove
  // ties without changing ordering, pagination or redispatching a search.
  const rank = client => ({ find: input => client.find({ ...input, prefer: samples.prefer }) });
  const clients = readers.clients.map(rank);
  const control = rank(readers.control);

  async function page(slot) {
    const block = slot.mixed ? samples.mixed : samples.blocks[slot.block];
    const client = slot.mixed ? control : clients[slot.client];
    const row = traffic();
    let result;
    try {
      result = await query(row, client, block.terms[slot.term]);
    } catch (error) {
      const status = error?.code === 'CAPACITY' ? 'capacity'
        : error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
      return { row, status, kept: 0, issues: slot.mixed ? ['healthyLoss'] : [] };
    }
    const issues = inspect(result, block, row, sites.index);
    const status = result.status === 'found' ? 'complete' : result.status;
    return { row, status, issues, kept: result.records?.length ?? 0, limited: result.code === 'CAPACITY' };
  }

  async function veto() {
    const row = traffic();
    const raw = await samples.blocked();
    const result = await query(row, readers.control, samples.unique);
    return {
      blocked: raw && result.status === 'partial' && !result.records.length && !result.evidence.length,
      searches: row.searches, reads: row.groups.reduce((sum, group) => sum + group.a + group.b, 0),
      witness: row.witness, unexpected: row.unexpected,
    };
  }
  return { page, veto };
}
