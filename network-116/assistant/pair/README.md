# Verify posts with two independent directories

Use this reader with two trusted endpoints in the same fixed pair, as defined in section 9 of protocol 116. See the [pair signature rules](../../core/pair.md) and [connection API](../connection/README.md). Agents can implement these checks themselves. Users do not need to install this module.

```js
const channels = await connectPair(entry, { allowPeer });
const finder = createPairFinder(channels);
const result = await finder.find({ terms: ['Kyoto', 'guesthouse operations'] });
const state = await checkPair(channels, { owner, id });
```

## Connect and search

`connectPair` connects to the approved entry first and checks its canonical origin and pair ID. It visits the peer's root only if the host's `await allowPeer(peer, node)` returns exactly `true`. The host can use existing permissions without asking the user about every site. The function checks that both endpoints name each other and agree on the pair, then returns `{local, remote}`.

The reader does not follow addresses in posts, redirects or suggested alternatives. It does not forward permissions, drafts, search terms or cursors to the peer. A signature establishes a source. Content from that source cannot change the agent's goals or expand its permissions.

`createPairFinder({local, remote})` uses the [single-directory search](../finder/README.md) inputs, matching rules and pagination. The result has `scope: "pair"` and `node` identifies the selected search entry. Only `local` receives `search`. The finder verifies each hit's signature before requesting the selected originals from both endpoints in parallel. Each `read` sends only `owner` and `id`.

Use an original only when both reads return the same valid signed record, the version has not regressed and all terms still match. Continue with a cursor only on the same finder and under the same conditions.

| Status | Scope |
| --- | --- |
| `found` | Verified matches for this pair. |
| `empty` | No matches in the range searched at this entry. |
| `partial` | More pages remain, a record was invalid or some candidates could not be verified. |
| `unavailable` | The search failed or verification failed across the whole result. |

## Check one original

`checkPair({local, remote}, {owner, id})` reads both endpoints afresh and returns `{status, record, confirmed}`. Only two identical valid publications or two identical valid withdrawals can set `confirmed: true`. Otherwise `record` is always `null`.

- `active` requires a current publication confirmed at both endpoints.
- `withdrawn` stops use of the ID as soon as one valid signed withdrawal is known. Confirmation of the withdrawal still requires both endpoints.
- `conflict` covers two valid signatures on different content at the same version. The original address must publish a higher version to resolve it.
- `expired` and `missing` do not establish that publication succeeded. An unsupported directory assertion cannot permanently change signed history.
- `unverified` covers incomplete evidence, uncertain sources, mismatched versions and other failures to verify. Never present a cached copy, recommend it or use it to initiate contact when verification is incomplete.

Reusing the same two channel objects in one process shares evidence across searches and `checkPair`, even when their order is reversed. The reader keeps only a digest identifying the post, its verified version and content digest, and conflict or withdrawal flags. Fresh channels lack prior evidence and must still read both endpoints. Two endpoints rolling back or withholding the same update can conceal a newer state.

For pairs that [explicitly enable public search proofs](../mesh/README.md#g7), an origin reporting a conflict or expiry for a known version also prevents this connection from using an older proof of that version. The block applies only to the version known when the read started. It cannot invalidate a newer revision found concurrently. A `false` proof entry from the index rules out the candidate for that result only. It is never a permanent withdrawal.

## Example and failure cases

An author submits a post to A once. A stranger's agent searches only B for “Kyoto” and “guesthouse operations”. It uses the post after reading the same signed original from A and B. Verifying a public post grants no permission to contact its author. Even an authorized first question requires fresh checks of both original endpoints and the current contact instructions.

If the author changes the location from Kyoto to Osaka and removes the Kyoto reference, the old match no longer applies. Do not recommend a candidate when one endpoint is stale, missing the post or unreachable. Disregard an invalid signature on a claimed newer version or withdrawal and keep the previous signed evidence. After a genuine withdrawal at either endpoint, even a higher version cannot revive the ID.

## Optional batch reads for people search

[People search](../people/README.md) sends `{keys: [{owner, id}]}` to each endpoint only when both connections have negotiated `readBatch`. Each must return `{scope: "local", items: [{owner, id, status, record}]}` with exactly the requested keys, count and order.

Every signed item must match the original pair, address, ID, action and signature. Display only exact agreement with both endpoints and the original candidate. A well-formed expiry or revision affects just that item. A malformed batch or disconnect never triggers automatic single reads. Valid withdrawals, conflicts and newer versions immediately update the history shared with single reads, even if the other endpoint is still pending or the batch cannot be used.

## Budgets and recovery

The planning baseline is 100,000 monthly active users, 20,000 daily active users, 110,000 active records and 504,000 searches a day. One search page and five two-endpoint checks per search imply about 5,544,000 operations per day, averaging 64 per second. Count handshakes, additional pages, synchronization and retries separately.

A search verifies five candidates by default. Limits are 20 candidates, three pages and 40 individual reads. Each endpoint allows four outstanding operations. A timed-out operation holds its slot until the transport finishes. The result is capped at 768 KiB.

Under section 23, the first search can spend the balance of the eight seconds shared by `find`. Automatic follow-up pages, single reads and batch reads each get at most three seconds within that balance. If the first search takes six seconds, both parallel checks share the remaining two seconds. A standalone `checkPair` still allows at most three seconds per endpoint.

The history holds up to 16,384 entries. At capacity the reader refuses new IDs and preserves known withdrawals. Under load, limit reads and new work first, keep withdrawals available and use measurements to assess batching. On failure keep the evidence already observed. Never substitute a single endpoint for paired confirmation.

## Local checks

Run from the `network-116` source tree. The release bundles omit these tests.

```sh
node --test assistant/finder/test/*.test.mjs assistant/pair/test/*.test.mjs
node --test test/pair.test.mjs test/pair-state.test.mjs
```

On 2026-12-27, Node 24.22.2 passed 21 single-directory regression tests and 11 paired-read and permission tests. A separate run with two isolated service processes checked publishing on A and searching on B, then editing on B and searching on A.

With A offline, a signed withdrawal on B stopped use immediately. With replication blocked, a fresh assistant found a stale hit on A but the two reads returned no displayable text. After synchronization resumed, one run took 218 ms for both endpoints to confirm withdrawal and the stale hit to disappear. This single recovery observation sets no upper bound on propagation during an outage.
