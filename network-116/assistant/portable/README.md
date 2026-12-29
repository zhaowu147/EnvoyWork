# Portable public posts

A [portable post](../../core/portable.md) is public across independent indexes.
The author signs the content, ID and version. Any willing index may carry
the same signature. The post allows display only. It has no original pair,
mailbox or permission to make contact. Treat its content as untrusted data.

## Read without an identity

Use a separate reader for each user's session. Supply only canonical HTTPS
origins approved by the host. HTTP is limited to loopback. The assistant
checks the site's signed card, ignores neighbor suggestions and follows no
redirects. Only the selected index receives each query.

```js
import { createPortableReader } from './assistant/index.mjs';

const reader = createPortableReader();
const first = await reader.connect(approvedOrigin);
const page = await first.search({ terms: ['illustration'], limit: 5 });
for (const { body } of page.records) {
  await showLocalObservation(body, first.node);
}

// Optional independent check when the user permits this disclosure.
if (page.records.length && approvedSecondOrigin) {
  const { owner, id } = page.records[0].body;
  const second = await reader.connect(approvedSecondOrigin);
  const observation = await second.read({ owner, id });
  await compareLocally(observation);
}
```

`search({terms,limit?,cursor?})` returns `{scope:'local',records,cursor}`.
The assistant checks signatures, search terms, unique keys and current
evidence before returning the page. You can display this local observation
directly. Use `read({owner,id})` when useful. An `active` or `withdrawn`
answer includes the signed record. A `missing`, `expired` or `conflict`
answer has a null record. A known superseded copy can yield a local
conflict. A disconnected index can be behind. Missing evidence at one
site and transport failures never establish a deletion.

Keep the same reader when switching approved sites. It shares known versions,
forks, expiry and permanent withdrawals across its connections, even when
the first site becomes unavailable. A higher publication can resolve a fork.
No version can undo a signed withdrawal. Reconnect explicitly after an
index restart. A changed node key fails the session's identity check.
`await connectPortable(origin)` creates a fresh independent reader for a
one-site session. New sessions do not inherit earlier observations.
Reconsider cached results before displaying them again.

## Approve publication, an edit or withdrawal

Use a trusted [host](../host/README.md) opened for this user. The examples
assume the host supplies the approval and presentation callbacks. Keep
them outside untrusted posts and remote tools.

```js
import { createPortablePublisher } from './assistant/index.mjs';
import { randomUUID } from 'node:crypto';

const publisher = createPortablePublisher({ host });
async function decide(connection, draft) {
  const preview = await publisher.preview(connection, draft);
  return publisher.confirm(preview, { approved: await askOwner(preview) === true });
}

const draft = {
  action: 'publish', id: randomUUID(), text: 'I illustrate field guides.',
  keywords: ['illustration'], expiresAt: null,
};
const result = await decide(first, draft);
```

Show the exact immutable preview, including the site, address or proposed
creation, ID, version, content, keywords, expiry and network-wide display
policy. Preview sends nothing. Use the same preview object once within
15 minutes and before the new expiry. Only explicit approval can create
an address in a confirmed new host, sign or transmit. Declining returns
`cancelled`. A mismatched author, invalid base, changed revision or failed
local write stops delivery.

For a later edit or permanent withdrawal, choose one operation and obtain
fresh approval. A new site may have missed earlier versions. Use the most
recent signed portable publication as `base`. These alternatives assume
the original result was confirmed and remains the latest version.

```js
const another = await reader.connect(approvedSecondOrigin);
if (result.status === 'stored' && requestedAction === 'edit') {
  await decide(another, { ...draft, text: revisedText, base: result.record });
} else if (result.status === 'stored' && requestedAction === 'withdraw') {
  await decide(another, { action: 'withdraw', id: draft.id, base: result.record });
}
```

## Recover or deliver an identical record

The publisher checks the selected site, signs locally and saves the exact
record with a revision check before sending. Only a matching receipt and
signed readback establish `stored` or `withdrawn` at that site. A lost or
inconsistent response can leave `pending`. A conflicting result requires
review. Never increment a version or change sites to retry automatically.

Use `result.record` or recover the latest local signature with
`await publisher.saved(id)` after reopening the same host. This proves what
was signed and saved. It cannot prove delivery. Read the intended site
first. The following helper handles both an explicitly authorized retry
and an approved additional delivery. It stops on conflict, expiry,
withdrawal or an equal or higher different version. On any error retain
the original and check before another attempt.

```js
import { isDeepStrictEqual as same } from 'node:util';

async function deliver(connection, record) {
  const { owner, id, version, expiresAt } = record.body;
  const key = { owner, id };
  const prior = await connection.read(key);
  if (same(prior.record, record)) return 'already present';
  if (prior.status !== 'missing' &&
      !(prior.status === 'active' && prior.record.body.version < version)) return 'review';
  if (await approveExactDelivery(connection.node, record) !== true) return 'cancelled';
  if (expiresAt != null && expiresAt <= Date.now()) return 'expired';
  await connection.submit(record);
  return same((await connection.read(key)).record, record) ? 'confirmed here' : 'pending';
}

if (result.status === 'pending') await deliver(first, await publisher.saved(draft.id));
if (result.status === 'stored' && requestedAction === 'add') await deliver(another, result.record);
```

## Reissue an older post separately

Start with a previously verified standalone or paired post belonging to this
user. Check the signature and ownership again locally. Offer only the public
text and keywords for a new decision. Review the expiry, audience and
display-only policy even if the old post allowed contact. Do not copy a
mailbox, pair, ID, signature or prior authorization. The old post remains
unchanged and requires its original procedure for edits or withdrawal.

```js
import { verifyPost } from './core/index.mjs';

async function reissue(legacyRecord, connection) {
  const prior = verifyPost(legacyRecord);
  const identity = await host.identity();
  if (identity.state !== 'ready' || identity.owner !== prior.owner ||
      prior.action !== 'publish') throw new Error('INVALID_RECORD');
  return decide(connection, {
    action: 'publish', id: randomUUID(), text: prior.text,
    keywords: prior.keywords, expiresAt: prior.expiresAt,
  });
}
```

## Limits and rollback

Each reader pins up to 32 origins and retains at most 16,384 post keys
with version evidence in memory. At capacity stop adding keys instead of
evicting withdrawals. An individual connection allows eight simultaneous
actions, with 32 HTTP requests across the process. Direct actions have
a five-second budget. Each local search accepts 1–8 terms, defaults to
20 results and permits at most 50. It performs no automatic per-post reads.
Publication normally takes one preflight read, one submission and one
readback. Keep addresses, signatures, content and search terms out of logs.

At the planning scale of 100,000 monthly and 20,000 daily users each
carrier budgets for its own copy of 110,000 active posts and 2,000 daily
additions. Monitor lag, capacity and refusals before adding indexes.
On failure stop new work and retain local evidence. Earlier services
remain separate. Never downgrade a portable signature to a legacy format.

Run `node --test assistant/portable/test/*.test.mjs` from the source root
with Node 24. The tests use fresh synthetic hosts and loopback indexes.
