import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createChat, createPublisher, openHost, openPostbox } from '../../assistant/index.mjs';

// Separate local storage per synthetic actor. Reopening cannot silently issue
// a new address. Only the explicitly requested exercise uses this approval.
export function actor(root, stack, name, pair, create) {
  const resources = new DisposableStack();
  stack.defer(() => resources.dispose());
  const host = openHost({ path: join(root, name + '.host'), create });
  resources.defer(() => host.close());
  const office = openPostbox({
    path: join(root, name + '.office'), host, create, channels: [pair.local, pair.remote],
  });
  resources.defer(() => office.close());
  const authorize = async preview => ['ask', 'accept'].includes(preview.action);
  const chat = createChat({ ...pair, office, authorize });
  const publisher = createPublisher({
    channel: pair.local, host, confirm: async preview => ['publish', 'edit', 'withdraw'].includes(preview.action),
  });
  return { office, chat, publisher, close: () => resources.dispose() };
}

export function draft(term, contact = false) {
  return {
    text: term + ' ' + randomUUID(), keywords: [], contact, audience: 'public', expiresAt: null,
  };
}

export async function publish(actor, term, contact) {
  const result = await actor.publisher.publish(draft(term, contact));
  assert.equal(result.status, 'published');
  assert.equal(result.version, 1);
  return { owner: result.owner, id: result.id };
}

export async function reserve(actor, until) {
  const route = await actor.office.reserve(until);
  assert.equal(route.sites.length, 2);
  return route;
}

export function question(record, until) {
  return { record, scope: randomUUID(), text: randomUUID(), until: until - 10_000 };
}

export async function receiveOne(actor, sent, kind) {
  const receipt = await actor.chat.receive();
  assert.equal(receipt.available, 2);
  assert.equal(receipt.total, 2);
  assert.equal(receipt.status, 'received');
  assert.equal(receipt.letters.length, 1);
  const [letter] = receipt.letters;
  assert.ok(letter.kind === kind && letter.mid === sent.mid && letter.thread === sent.thread);
}

export function copies(delivery, expected) {
  assert.equal(delivery.status, expected);
  assert.equal(delivery.copies, 2);
}

export async function checkEmpty(actor) {
  // Inspect the signed mailbox pull too: local duplicate suppression alone
  // cannot demonstrate that an acknowledged packet is gone from both stores.
  const result = await actor.office.pull();
  assert.ok(result.available === 2 && result.total === 2 && result.packets.length === 0);
  const receipt = await actor.chat.receive();
  assert.ok(receipt.status === 'empty' && receipt.letters.length === 0 && receipt.available === 2);
}
