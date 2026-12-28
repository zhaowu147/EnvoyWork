import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';

function requireResult(ok, code = 'UNAVAILABLE') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

async function participant({ root, stack, local, remote, api }, name) {
  const { openHost, openPostbox } = api;
  const host = await openHost({ path: join(root, name + '.sqlite'), create: true });
  stack.defer(() => host.close());
  const office = openPostbox({
    path: join(root, name + '-mail.sqlite'), create: true, host, channels: [local, remote],
  });
  stack.defer(() => office.close());
  await office.reserve(Date.now() + 600_000);
  const { owner } = await host.identity();
  requireResult(owner && office.route()?.sites.length === 2);
  return { owner, host, office };
}

// A pending receipt belongs to this action only if the publisher identifies
// the exact version just approved. No inference from server-wide counters.
export function writeFailure(row, approved, error) {
  if (row?.status === 'pending' && approved) {
    return row.acknowledged === true ? 'pendingAcknowledged' : 'pending';
  }
  if (['conflict', 'cancelled', 'draft'].includes(row?.status)) return row.status;
  if (!row && !approved && error?.code === 'UNAVAILABLE') return 'unavailableBeforeApproval';
  return 'unknown';
}

function postWriter(channel, { host, owner }, { createPublisher }) {
  return async function write(action, text, prior, contact = false) {
    const version = (prior?.version ?? 0) + 1;
    const draft = { text, keywords: [], audience: 'public', expiresAt: null, contact };
    let approved = false;
    let approvedId;
    const publisher = createPublisher({
      channel, host,
      confirm(view) {
        if (approved) return false;
        approved = view.owner === owner && view.action === action && view.version === version
          && view.node === channel.node && view.peer === channel.peer && view.pair === channel.pair
          && view.text === text && view.audience === 'public' && view.expiresAt === null
          && same(view.keywords, []) && same(view.contact, contact)
          && (!prior || view.id === prior.id);
        if (approved) approvedId = view.id;
        return approved;
      },
    });
    let row;
    try {
      row = action === 'publish' ? await publisher.publish(draft)
        : action === 'edit' ? await publisher.edit(prior.id, draft)
          : await publisher.withdraw(prior.id);
      const status = action === 'withdraw' ? 'withdrawn' : 'published';
      requireResult(approved && row.status === status && row.owner === owner
        && row.version === version && row.id === approvedId && row.action === action,
        row.status === 'conflict' ? 'CONFLICT' : 'UNAVAILABLE');
      return row;
    } catch (error) {
      const sameAction = row?.owner === owner && row.action === action
        && row.version === version && row.id === approvedId;
      const state = row?.status === 'pending' && !sameAction
        ? 'unknown' : writeFailure(row, approved, error);
      throw Object.assign(new Error('WRITE_FAILED'), { code: error.code, state });
    }
  };
}

async function contactPost(pair, write, office, { checkPair }) {
  const route = office.route();
  const { owner, id } = await write('publish', '合成通信练习', null, route);
  const deadline = performance.now() + 10_000;
  do {
    const state = await checkPair(pair, { owner, id });
    if (state.confirmed && state.status === 'active') {
      requireResult(state.record.body.version === 1 && same(state.record.body.contact, route));
      return state.record;
    }
    await delay(125);
  } while (performance.now() < deadline);
  requireResult(false);
}

async function revisions(measure, write, round) {
  const first = await measure('publish', () => write('publish', '合成初稿 ' + round));
  if (!first) return;
  const text = '合成改稿 ' + round;
  const edited = await measure('edit', () => write('edit', text, first));
  if (edited) await measure('withdraw', () => write('withdraw', text, edited));
}

async function correspondence(measure, pair, sender, inbox, record, round, { createChat }) {
  const scope = '合成练习第' + round + '题';
  const text = scope + '可否说明？';
  const { office, owner } = sender;
  const until = Math.min(office.route().until, record.body.contact.until) - 1000;
  let approved = false;
  const outbox = createChat({
    ...pair, office,
    authorize(view) {
      if (approved) return false;
      approved = view.action === 'ask' && view.kind === 'ask' && view.from === owner
        && view.to === record.body.owner && view.basis.signature === record.signature
        && view.scope === scope && view.text === text && view.until === until
        && same(view.route, record.body.contact) && same(view.reply, office.route());
      return approved;
    },
  });
  let mid;
  await measure('ask', async () => {
    const result = await outbox.ask({ record, text, scope, until });
    if (approved && ['stored', 'unknown'].includes(result.status)) mid = result.mid;
    requireResult(mid && result.status === 'stored' && result.copies === 2);
    return result;
  });

  // A failed response can follow a successful delivery. Pull exactly once.
  await measure('receive', async () => {
    const result = await inbox.receive();
    const found = result.letters.find(letter => letter.kind === 'ask' && letter.from === owner
      && letter.to === record.body.owner && letter.basis.signature === record.signature
      && letter.scope === scope && letter.text === text && letter.until === until
      && (!mid || letter.mid === mid));
    if (found) mid = found.mid;
    requireResult(found && result.status === 'received' && result.available === 2 && !result.more);
    return found;
  });
  if (mid) await measure('taken', async () => {
    const proof = await outbox.status(mid);
    requireResult(proof.status === 'taken' && proof.copies === 2);
    return proof;
  });
}

export async function prepareActivity({ root, local, remote, stack, api }) {
  const pair = { local, remote };
  for (const site of [local, remote]) {
    const url = new URL(site.node);
    requireResult(url.hostname === '127.0.0.1' || url.hostname === '[::1]', 'INVALID_INPUT');
  }
  requireResult(local.peer === remote.node && remote.peer === local.node
    && local.pair === remote.pair, 'INVALID_INPUT');
  const options = { root, stack, api, ...pair };
  const receiver = await participant(options, 'receiver');
  const sender = await participant(options, 'sender');
  const write = postWriter(local, receiver, api);
  const record = await contactPost(pair, write, receiver.office, api);
  const inbox = api.createChat({ ...pair, office: receiver.office });
  let round = 0;
  return async function cycle(measure) {
    requireResult(round < 5, 'CAPACITY');
    round += 1;
    await Promise.all([
      revisions(measure, write, round),
      correspondence(measure, pair, sender, inbox, record, round, api),
    ]);
  };
}
