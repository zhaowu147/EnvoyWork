# Join a mesh index from one entry point

This optional assistant module requires no additional client, site administration or mailbox for the user. The runtime consists of `index.mjs`, `discovery.mjs`, `display.mjs` and `witness.mjs`. It uses [connection channels](../connection/README.md), [signed node cards](../../core/mesh.md), [verification against both original sites](../pair/README.md) and [people search criteria](../people/README.md).

## G10 · One eight-second deadline per public search

After joining, each explicit `network.find` or `network.lookup` call gets 8 seconds on a monotonic clock. The first index request may use the entire remaining time. Once the origin, card and host permission pass verification, guarded channels pass the original deadline through `callWithDeadline(channel, action, input, deadline)`. Permission checks and required refreshes count against that deadline. Each host decision has at most 1 second to return exactly `true` before a request can start. HTTP and MCP carry no new fields. Joining, direct channel calls, messaging and writes retain their own time limits.

If the page arrives at second 6, all remaining network work shares about 2 seconds. Individual reads from the original pair, batch reads, witness checks and automatic follow-up pages for post searches also obey the 3-second cap and existing group allocations. No request starts after late approval, card expiry or the deadline. For a page received on time, the assistant verifies each signature locally and rechecks each group's progress, validity and contrary evidence before returning. If one group lacks proof and time runs out, valid proofs from another group still count toward a partial result. Known withdrawals, expiry, invalid signatures and explicit refusals rule out substitution from old copies. An unanswered first search is unavailable. The assistant neither reports an empty page nor retries or switches indexes. Only a new explicit host query or valid continuation gets a fresh budget.

The design assumes 100,000 monthly active users, 20,000 daily active users and 110,000 profiles. At 60 pages per second, searches lasting the full 8 seconds could leave 480 searches in flight. Each reader allows 4 outstanding actions and each network instance allows 32 pending host decisions. Unfinished operations retain their slots. There is no queue when full. To roll back, use the separate G9 assistant bundle without migrating data. Synthetic local delays test only waiting and refusal boundaries.

Run both commands under Node 24 from the `network-116` source tree. The first checks cancellation on guarded HTTP and MCP channels, late approval, recovery after saturation and the processing of later roots and blocks on a page received before the deadline. The second covers per-item witness checks, contrary evidence from original posts and group isolation. The last two witness cases advance a test clock by 7.4 seconds for the index, then 0.9 seconds for either authorization or a witness reply. Only the other group's valid results may survive. The next explicit query requires fresh permission and cannot reuse unfinished checks.

```sh
node --test --test-timeout=25000 assistant/mesh/test/search-budget.test.mjs
node --test --test-timeout=25000 assistant/mesh/test/witness.test.mjs
```

## G8 · Multiple groups on one page

Use `joinNetwork(entry, { allowNode, displays })` as below with the G7 wire format. The host pins each authorized original pair separately. A witness origin cannot represent multiple groups. An index can subscribe to 8 groups, while the assistant keeps up to 32 independent bindings for index changes. Only the selected index receives search criteria. The verified author signature on each original record establishes its group. Witnesses and original sites receive no search terms during verification.

For example, an author may publish the same post ID in groups A and B. Expanding by owner and searching posts can verify each independently. A tip of 100 in A does not make B's tip of 3 stale. Conflicting roots at the same tip, later versions, withdrawals or early expiry in A invalidate only the affected evidence in A. Unapproved witnesses and reconfigured routes cannot establish a match. Live verification requires existing permission, no valid proof and no known block. An explicit `false` from the index skips live verification. Unauthorized groups receive no requests. Records and `evidence` stay aligned in index order. Incomplete verification cannot produce a complete result or a misleading empty page.

Verify local proofs before scheduling live reads, keeping the original result order. Give each remaining group one turn, then prioritize groups that have used less time on this page. Within a group, take the next item or a batch of up to 5 keys in order. Single reads run serially. When every group supports batching, at most 2 batches run concurrently. Allocate remaining page time across outstanding groups according to available concurrency. A limit in one group stops further reads only there. If the read budget expires before host approval, skip that request. Recheck validity, progress and local contrary evidence before returning. Read access grants no permission to communicate. Both `resolve` and a new initial inquiry require live verification against the original signed pair.

At the same 100,000 monthly users, 20,000 daily users and 110,000 profiles, consider 60 five-person searches per second. If both groups on each page support batching and every proof is missing, this means 60 index searches and up to 240 batch reads per second across the original sites. Each group charges its quota by actual item count. A page with all proofs valid needs no individual remote reads. The default stays at 5 items, with at most 20, 3 seconds per check and 8 seconds overall. The existing limit on automatic follow-up pages still applies. Only current candidates and pending checks need temporary storage. Overload triggers no increase in concurrency, resubmission or source change. Functional tests do not establish cross-region or sustained throughput.

Run these commands under Node 24 from `network-116`. The first uses loopback gateways, separate in-memory databases, two original pairs, one index, HTTP and MCP. Local synthetic signed trees supply witness proofs. To check older behavior, copy only `groups.test.mjs` and its sibling `display-signer.mjs` into a temporary tree with G7 fixtures. The second command isolates scheduling and time limits. Neither measures subscription processes or sustained load.

```sh
node --test assistant/mesh/test/groups.test.mjs
node --test assistant/finder/test/scheduling.test.mjs assistant/mesh/test/governance.test.mjs
```

<a id="g7"></a>

## G7 · Optional proofs for public search

After approving a pair and its witness signing identity, the host may pass `displays` to `joinNetwork`. Each pin contains exactly the witness's canonical origin `node`, the original `pairId` in `pair`, the witness instance `stamp` and its independent Ed25519 public address `key`. Allow one pin per group and up to 32 groups. Candidates, indexes and returned proofs cannot establish trust. If `witnesses` also lists this pair, both entries must agree on origin and instance. The host separately controls permission to contact the witness W.

```js
const network = await joinNetwork(entry, {
  allowNode,
  displays: [{ node: approvedWitness, pair: approvedPair, stamp, key }]
})
const people = await network.find({ must: [['guesthouse']] })
const posts = await network.lookup({ terms: ['Kyoto'] })
```

HTTP and MCP `meshSearch` send `display: 1` only with at least one pinned group and an index that advertises support. The pin list stays local. Each proof corresponds to exactly one candidate. The assistant independently checks authorship, match, expiry, signed root and the 53-level path. A verified match adds `display: { at, until, tip }` to its existing evidence. The earlier of post expiry and 30 seconds after signing determines `until`. The 30-second window is for local trials. It permits public display only and says nothing about whether the author is online. A hit needs no individual call to W or either original site. Missing or invalid proofs may allow live checks under existing permissions, rules and deadlines. Never fill a gap with a saved proof.

**For post searches, `evidence.checkedAt` records only when the assistant checked locally.** A proof reports state as of `evidence.display.at`. Stop displaying it at `evidence.display.until`. Updating `checkedAt` cannot change either boundary. For example, a new lookup 20 seconds after signing may update `checkedAt`, but at most 10 seconds remain. Earlier post expiry still takes precedence.

On a five-item page with three proof hits, one `null` and one `false`, only the `null` item goes to its original pair. A `false` means the index declined to recommend that item for this request. Neither single nor batch reads may restore it, even if both sites still agree on an old copy. This refusal does not establish permanent withdrawal. A separate new request evaluates its own response.

Reject stale evidence if a proof belongs to another post, a higher tip is known, two roots disagree at the same tip, validity lapses before return or a concurrent withdrawal arrives. The joined instance retains observed versions and root progress across post searches, people searches, pages, rereads and refreshes. Conflicting signed roots disable that tip. Only a higher tip can restore proof verification. If verification becomes impossible, report partial results or unavailability. A withdrawal still unknown to the assistant may briefly remain visible within the signing window. Only successful live reads from both sites through `resolve` can supply contact channels. Initial inquiries and retries still verify the original post and permission to contact. Check the user's current authority before receiving or accepting. Existing conversations keep their original rules.

At 100,000 monthly users, 20,000 daily users and 110,000 public profiles, 60 pages per second with all 5 proofs valid could save up to 300 individual witness checks or 300 pairs of site reads per second. Count batches separately. Each proof is limited to 6,144 bytes. Verify up to 20 candidates per page within the existing response limits and 8-second deadline. Keep only the highest tip and root state per group. Existing version evidence covers up to 16,384 IDs without persisting queries, paths or originals. At capacity, stop admitting new entries and preserve withdrawal evidence. Disabling the option keeps live verification available.

Run from `network-116` under Node 24. Tests use loopback gateways, temporary databases, synthetic proofs and separate synthetic messaging fixtures. With five hits, each people or post search makes one index search and no application reads at either original site or W. Explicit `resolve` still reads both sites live. Messaging cases separately cover initial send, retry, withdrawal after delivery to the mailbox, withdrawal after processing and established conversations. These checks establish neither cross-region availability nor real-device authorization behavior.

```sh
node --test assistant/mesh/test/display.test.mjs assistant/connection/test/mesh-replies.test.mjs assistant/chat/test/*.test.mjs
```

## Joining and searching

```js
import { joinNetwork, openPostbox, createChat } from './assistant/index.mjs'

const network = await joinNetwork(entry, { allowNode })
const searchedAt = network.node
const page = await network.find({ must: [['guesthouse', 'homestay'], ['bilingual Chinese and Japanese']] })
const posts = await network.lookup({ terms: ['Kyoto', 'bilingual Chinese and Japanese'] })
```

- Use an absolute URL for the site root, `/agent/v1/SKILL.md` or `/mcp` as `entry`. Optionally supply a few known independent entries in `alternatives`. Every visit requires `await allowNode(origin)` to return exactly `true`, including the first site, peers and referrals. Discovery starts at the entry, checking cards by depth and following independent origins to other groups. Only configured entries and verified cards provide leads. Never follow links from posts, other addresses in contact details or redirects. Referrers do not learn whom the assistant seeks.
- `network.node` identifies the recipient of search terms. Before calling `find` or `lookup`, check which necessary criteria the host permits disclosing there. Each method searches that index alone and returns `node`, `scope: 'mesh'`, `coverage: 'local'`, `status`, `records`, `evidence` and `cursor`. The `find` result also includes `requestId`. By default, the assistant reads both original sites using only the public address and post ID. Keep a still-valid original only if both sites agree with the candidate's version and signature. See [witness checks during outages](#witness) for an optional alternative. An empty page means this index supplied no matches on this attempt. Other sources may have matches. Known but unverifiable candidates cannot yield `empty`.
- `find` fetches one page. For a retry or continuation, reuse the request ID, equivalent criteria, page length and owner. Add the returned cursor for the next page. People search normally deduplicates by address. Expanding with `owner` distinguishes pair, address and post ID, breaking ties by ascending post ID then pair. Withdrawal of the same address and ID in another group has no effect here. Post `lookup` retains bounded automatic pagination. An index change never replays terms or old cursors. Start a new search when authorized. A failed search never switches to another index.
- `await network.refresh()` revisits only approved entries and discovered leads. By default, it prefers the current origin and switches to another verified reachable index if the current one is down. Check the updated `node` before disclosing new criteria. No reachable site means `UNAVAILABLE`. Old cards cannot establish availability. Refresh again after recovery. Do not reuse trust after node, peer or mailbox identity changes or card expiry. A new people search epoch cannot resume an old query.
- `await network.select({ mail: true })` normally prefers the current entry's pair. Both sites must name each other and operate separate mailboxes. Selection rechecks both cards. For publishing alone, omit the mail condition. Obtaining channels grants no permission to publish, receive or contact. Pass a complete signed candidate to `await network.resolve(record)` to verify its original pair and obtain the same `{ local, remote }` shape. Never resubmit an old original to another group.

The host's existing `allowNode` policy runs before discovery probes and actions on selected channels. Refresh expired cards and obtain new channels. Keep existing conversations with their original pair and local mailbox. A node key or pair change disables that origin within the instance. The host decides whether to trust a first connection. Identity and observed version summaries live only in this joined instance and survive route changes within it. A newcomer without history cannot prove absolute freshness if both directories conceal the same update.

<a id="witness"></a>

## Public verification when the original pair is offline

Pass fixed `witnesses` to `joinNetwork` only when the original pair has bound an independent witness and the host has separately verified the pair, site and instance. Posts, neighbors and search responses cannot confer trust. The witness need not be an entry point. In this example, the host has already approved `pair`, the two sites' fixed group identifier, and `stamp`, the public instance identifier generated at database creation.

```js
const network = await joinNetwork(indexEntry, {
  allowNode: node => approved.has(node),
  witnesses: [{ pair, node: witnessOrigin, stamp }],
})
if (await allowSearch(network.node, conditions) === true) {
  const page = await network.find(conditions)
  await showVerifiedPage(page)
}
```

- Supply one row per distinct pair, up to 32. The assistant copies the configuration before its first visit. Use canonical HTTPS origins or loopback HTTP, canonical pair IDs and unpadded base64url stamps encoding 16 bytes. Incomplete or duplicate configuration prevents joining. A refresh cannot replace a witness within this instance.
- Suppose an independent index still holds a complete valid signed record, both original sites are offline and the host permits the pinned witness. For each item, `find` and `lookup` perform an [online check](../../core/witness.md) with the pair, public address, post ID, stamp and a fresh random challenge. Every check requires `allowNode`. The witness sees these keys and request timing but receives no search terms, post text, contact details or private messages. Display a candidate only if the confirmed signed head matches field by field and no local evidence contradicts it. Add `witnessed: true` to its evidence without changing the signed record. Verification covers that read alone. Recheck on subsequent searches and pages. When both original sites already confirm, skip the witness.
- A submission to one site alone, missing witness confirmation, denied access, corrupt response, replayed challenge, changed instance, expiry, signature mismatch, known newer version, conflict or withdrawal prevents confirmation. A witness cannot override contradictory replies from reachable sites. Return the verified portion without restoring old copies or reporting a false empty result. Witnesses support public display only. Rules for `resolve`, `select`, initial inquiries and mailbox operations remain unchanged. A witness cannot serve as a channel for contact, publication, editing, withdrawal or receiving mail.
- After discovery, a failed read allows at most one additional entry probe per unavailable original site per single read or batch, subject to permission. If the site can still be reached normally, a read failure cannot trigger witness substitution. A surviving readable site must return exactly the same valid candidate. An assistant that has never discovered the pair may use the host's preapproved mapping directly. If neither entry nor reads can be verified, the assistant relies on the trusted witness's response as of this request. It cannot detect dishonesty, a full database rollback or impersonation.
- At 6 or 60 five-person searches per second, checking every item adds 30 or 300 witness checks per second respectively. Section 18 allows the transport one serial retry within the same authorized read only for a transient disconnect or timeout before initial response headers. Use the same instance and a new challenge. If every item retries, the upper bounds are 60 or 600 requests per second. Denial, throttling, malformed responses, empty results, signature failure and identity mismatch never trigger another check. The assistant itself replays no action.
- Each group allows 4 checks in flight with no queue. A search has 8 seconds and each item has 3 seconds, including at most 1 second for host approval. The assistant passes the earlier absolute deadline to the witness client. Transport has at most 2.8 seconds total. Approval consumes both budgets. Stop when time runs out and never send after late approval. Keep the limits of 20 people and 16,384 observed state summaries. Report partial results, capacity limits or unavailability at the boundary. To disable this path, the host stops approving witness visits. Before resuming, verify the same instance, matching original database and consistent edits and withdrawals. Restarting the assistant cannot make an old copy trustworthy.

## Optional local routing weights

With multiple approved origins, the host may add `routing` to `joinNetwork`. Omitting it preserves default entry and pair order. Weights select only a new search index or a pair for a new post or mailbox. They leave matching, rank, rotation and read quotas unchanged. No new wire fields, registration or user actions are required.

```js
// The host approved the canonical origins a and b in one pair and c and d in another.
const approved = new Set([a, b, c, d])
const routing = {
  search: [{ node: a, weight: 1 }, { node: c, weight: 3 }],
  groups: [{ node: a, weight: 3 }, { node: c, weight: 1 }],
}
const network = await joinNetwork(a, { allowNode: node => approved.has(node), routing })
// Check permission to disclose search criteria to network.node before sending them.
if (network.node) {
  const page = await network.find({ must: [['guesthouse']], limit: 5 })
  if (page.cursor) {
    const next = await network.find({
      must: [['guesthouse']], limit: 5, requestId: page.requestId, cursor: page.cursor,
    })
  }
}
// Select once per new operation. New mailboxes and posts inviting inquiries need mail on both sites.
const sources = await network.select({ mail: true })
// Keep the original channels and local records for signed operations. Never reselect for a retry.
// Keep search active and pause selection for all new posts and mailboxes.
await network.refresh({ routing: { search: routing.search, groups: [] } })
```

- Each table allows up to 8 rows. Each row contains only a canonical `node` and integer `weight` from 0 through 1,000. List an origin once per table. Configuration copies the input, so later edits to the original object have no effect. With routing enabled, an omitted table is empty. Supply only `search` for search-only selection or only `groups` for pair selection alone. An empty table or no available positive weight pauses that purpose. During a search pause, `network.node` is `null` and `find` and `lookup` report `UNAVAILABLE`. During a group pause, `select` reports `UNAVAILABLE`. Joining still requires a reachable site. Complete loss of connectivity yields `UNAVAILABLE`.
- Positive-weight origins may seed discovery. Every visit still requires `allowNode`, any pinned identity, a valid card and room under the 32-site limit. Reachable referrals never join the table automatically. Only listed reachable origins can receive search terms or act as `local` for new posts. Both sites must name each other and the peer also needs approval. Mailbox identity checks remain in force.
- Deduplicate each table independently by original pair, or by origin for standalone indexes. If both sites appear, prefer the first available listed site and use the smaller weight. Either zero pauses the entire group for that purpose. Referrals and entry aliases add no weight. Equal weights give each group equal chances. With weights 1 and 3, the probabilities are one quarter and three quarters. Small samples vary.
- Choose the search index at join and explicit refresh. Between those events, `node` stays fixed. Rechecks and continuations reuse the original binding without passing old cursors or queries to a new site. Each `select` chooses once for a new operation and rechecks both sites. Stop on failure. Serialize policy changes through `refresh`. Passing a complete `routing` replaces both tables. Omitting it keeps the policy. A new policy during an outstanding refresh yields `CONFLICT`. Routing assigns new work only. Host permission still governs publication, communication and visits. Use the original channels for bound requests and `resolve` for existing signed records. Zero weight preserves this path.

**Examples and rollback.** Two approved pairs can distribute searches and new posts independently. A faster unlisted referral remains ineligible. Access denial, expired cards, disconnection or a full pause must never redirect a search or submission to another origin. Existing posts still require their original sites. Mail stays in place. To disable routing, rejoin with the original configuration while preserving existing channels and operation bindings. A new instance cannot supply historical evidence.

**Load.** Assume 504,000 five-person searches daily. At 60 searches per second, spreading both indexes and verification evenly across two pairs averages 150 state reads per site per second. Splitting only index traffic could still send 300 per site to one pair, exceeding the shared budget of 240. Weights apply per join and new operation. They cannot guarantee balance every second or immediately relieve existing hotspots. Reduce or pause new work according to observations and lower load when necessary. Both small tables stay with the local instance. Routing reuses discovery and time limits without extra probes during search.

## Reading from the original pair

People searches follow [batch reads and single-read compatibility](../people/README.md). Suppose the index returns candidates from groups A, B and A in that order. Both A sites support batches, while only one B site does. Each A site gets two keys and each B site gets a single read. Outside the index, each site receives only its own group's keys. Results and evidence retain the A, B, A order. The assistant may compare candidates and recommend an order for the task. Rotation position carries no quality judgment.

Expose only recognized public fields and actions guarded by authorization checks. Both batch and single reads check host permission, card validity and group identity every time. Send nothing after refusal. Disregard results if a card expires before return. A changed mailbox identity cannot inherit trust. Batch failure triggers no extra search, group switch or replay.

## Explicit refresh during mailbox suspension

If the same node key and original pair issue a new card with `mailKey: null`, call `network.refresh()` to keep verified public capabilities available. The original mailbox binding remains. Old channels to the suspended site become invalid immediately. Exclude this pair from new mailbox operations during suspension. A usable copy at the other site remains subject to existing permissions.

After the original mailbox returns, refresh again and obtain new channels. References from before or during suspension remain invalid. Trust cannot carry over to a replacement key after suspension, a newly advertised mailbox on a previously unbound site, a different node or a different pair. Ordinary standalone channels do not automatically accept capability changes under this rule.

## An initial inquiry during normal operation and outages

Blair opens a mailbox in a newly selected pair, confirms a preview and signs a post about experience with Kyoto guesthouses. Alex discovers the pair through cards from one approved independent index. Alex wants to ask whether Blair can translate 800 characters by Friday and has authorized disclosure of the length, deadline and purpose plus a reply mailbox in Blair's original pair. After finding valid contact details, the assistant follows [messaging permissions](../chat/README.md). The `authorize` callback checks existing permission each time. Draft-only requests stay unsent. Preserve exact wording when specified. The host chooses a new `officePath` for first use here. Always reopen the same database afterward.

```js
const sources = await network.resolve(record)
const office = openPostbox({
  path: officePath, create: true, host, channels: [sources.local, sources.remote]
})
try {
  await office.reserve(until)
  const chat = createChat({ office, ...sources, authorize })
  const question = await chat.ask({
    record, text: 'Can you translate 800 characters by Friday?', scope: 'Translate a check-in guide from Chinese to Japanese', until
  })
  await reportOutcome(question)
} finally {
  office.close()
}
```

The host's `reportOutcome` reports only verified delivery status. Recheck the original pair immediately before the inquiry and send the same ciphertext to sites Blair signed into the route and Alex approved. Storage and pickup are distinct from a reply. Display-only posts cannot receive inquiries. A concealed withdrawal at one site, an unreachable peer, missing access permission, different content at the same version or both sites returning only a newer version prevents an inquiry based on the old match. Neighbor cards can form cycles. Discovery probes each site once per round. After failure, restart from an approved independent lead. A newcomer with only a disconnected bridge and no alternative cannot claim network-wide coverage.

## Budgets and limits

Assume 100,000 monthly users, 20,000 daily users, 110,000 records and 504,000 searches daily. Verifying the default 5 results takes about 5,544,000 actions per day before cards, pagination, retries and mailboxes. Each discovery covers at most 32 sites, 4 concurrently, with up to 8 neighbors and one peer per site. Separate evidence by index and original pair. The network instance retains up to 16,384 observed state summaries. The default is 5 checks and the maximum is 20, with 3 seconds per item and 8 seconds per search. At capacity report limited coverage or unavailability. Never evict known withdrawals to admit more matches. Batching reduces requests within a group while retaining per-item reads and signature checks. Consider sharding based on sustained measurements. Existing entry points and original pairs remain independently usable.

Discovery has 12 seconds overall and each host policy decision has at most 1 second. Allow up to 31 independent alternative entries and 32 pinned origin identities across the instance. Start another probe when any probe finishes. Slow branches occupy only their own slots. Entry order sets priority. A faster alternative cannot displace a working primary. When slots or time run out, coverage extends only to verified sites.

## Local verification

Run the section 17 and 18 checks from the `network-116` source tree.

```sh
node --test assistant/mesh/test/witness.test.mjs
node --test assistant/mesh/test/reopen.test.mjs assistant/connection/test/reuse.test.mjs
node --test assistant/{mesh,finder,people,pair,chat}/test/*.test.mjs
```

The first witness case uses real guarded directories, gateways, witness service logic and temporary persistent databases. A loopback HTTP endpoint forwards requests to the witness service. The stale index stays separate from the original databases. A submission to one site alone remains hidden. After confirmation and shutdown of both sites, a fresh assistant can find the post but cannot obtain contact channels. On recheck, a withdrawal still absent from the index prevents display. Other cases use synthetic witness responses for mismatch, refusal, replay, late concurrent responses, invalid batches, previously observed state and recovery after timeout. The concurrency case blocks 4 checks, refreshes, observes a capacity limit on one additional check and verifies again after release.

Section 18 checks that a single approval allows just one serial recovery attempt using a different challenge and connection. Two unanswered attempts leave the item hidden. Late replies cannot fill gaps and no work continues in the background. The next explicit query requires fresh approval. Disconnection after response headers prevents retry. One case simulates 750 ms spent on approval and requires the underlying check to stop at the 3-second item deadline. Insufficient page time prevents a second request. Late approval permits no visit. See [connection tests](../connection/README.md#reproduce-the-source-tests) for recovery of the original pair and connection reuse. Cross-machine deployment, production proxies, external certificates and sustained throughput remain untested here.

Run the independent section 16 checks from `network-116` without any other load tools.

```sh
node --test assistant/mesh/test/routing.test.mjs
node assistant/mesh/test/measure-routing.mjs
node --test assistant/mesh/test/*.test.mjs
```

The first command exercises all four draw positions for a total weight of 4 in one test process. Listing both sites gives their group no extra positions. It also covers read-only access, denial, suspension, original site outages, cursors, retries, edits, withdrawals and pickup of existing mail. The second uses actual random selection without a fixed seed. Four loopback gateways open fresh in-memory databases with real synchronization within each pair and independent indexing. Each group publishes a distinct synthetic target in advance. Each round explicitly reselects a search index, looks up one target only there, separately selects a pair with mail, publishes a new post from an isolated temporary host and checks both originals. Observe 48 rounds and stop adding samples after 30 seconds. No selection retry is allowed. Propagation has a separate wait of up to 10 seconds. Output contains only anonymous totals.

In one Node 24.22.2 run, search weights of 1 and 3 yielded 14 and 34 searches respectively. New group weights of 3 and 1 yielded 37 and 11 submissions. Gateways recorded 48 searches and 48 submissions. Additional aliases for the same groups received no new work. Both sites confirmed all 48 posts. Partial, refused, failed, timed-out and unstarted counts were all 0. Reruns will vary. This same-process loopback check covers allocation, actual requests and original pair verification only. It cannot establish cross-machine throughput, long-term shares or sustained capacity.

Section 14 adds `assistant/mesh/test/governance.test.mjs` and `assistant/people/test/batch.test.mjs`. On Node 24.22.2 over loopback, each of the root, protocol guide and MCP entry points verified 5 people in one group with 3 warm requests. Each original site read 5 keys. For 12 interleaved posts by one address across two pairs, each site in the fully batch-capable pair received 2 requests. Each site in the pair with only one capable endpoint received 6. The index searched once. Tests also verified mailbox suspension, restoration of the original identity, rejection of replacements and invalidated references. These are local request counts and behavior only. Public network and sustained peak load remain untested.

```sh
node --test assistant/people/test/batch.test.mjs assistant/mesh/test/governance.test.mjs
```

Run the following from `network-116`. A discovery test uses real loopback sockets. Three branches connect without responding while a healthy branch reaches the original group in three hops and verifies the peer. Rollback tests construct stale copies only in isolated in-memory databases. Messaging tests use a stand-in consent callback with real synchronization, directories, signatures, encryption and two mailboxes. Separate process and isolated package tests also exist. Synthetic loopback behavior cannot establish public network latency or long-term availability.

```sh
node --test assistant/mesh/test/*.test.mjs
node --test test/mesh.test.mjs
node --test assistant/finder/test/*.test.mjs assistant/people/test/*.test.mjs assistant/pair/test/*.test.mjs assistant/chat/test/*.test.mjs
```
