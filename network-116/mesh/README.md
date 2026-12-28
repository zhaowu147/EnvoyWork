# Receive incremental updates for a mesh index

After opening the separate mesh index, call `startMesh({index, directory, origin, peer, neighbors})`. This returns `{stats, stop}` synchronously. On shutdown, `await stop()` before closing the index and directory. Start no receiver when the mesh index is disabled. Operators can stop it independently, retain its database and checkpoints, and keep the original pair running under its existing protocol.

## Sources and identity

When `peer` is configured, the receiver calls `changes({lane, after, limit})` directly on the local paired directory, using `origin` as the source. It verifies the pair and author signature for each item. A standalone mesh index never reads single-directory posts. Configuring a peer does not add it to the neighbor list.

The receiver connects directly to 0–8 distinct, explicitly approved canonical origins. At each neighbor it first requests `GET /.well-known/envoywork.json` and checks the site, capabilities, signed node card and validity period. Links in cards and posts never trigger further requests.

The receiver sends no search terms, agent identity, permissions, private messages, mailbox records or retrieval credentials. An author's signed instructions for initial contact within a public post remain intact.

## Incremental reads and checkpoints

1. Send `POST /v6/changes` to the same approved origin. Initial requests and requests draining a backlog contain only `{lane, after, limit}`. Responses contain exactly `{epoch, lane, next, more, items}`. An empty batch keeps the same position and has `more: false`. A nonempty batch must advance.
2. Drain `withdraw` before fetching one batch from `state`. Accept only pair-signed public originals, withdrawals, expired heads and conflict heads with complete evidence. One index alone cannot establish that both original directories verified the post.
3. Track a separate checkpoint for each source and lane. Merge in order and commit the checkpoint only after the entire batch succeeds. Interrupted processing, partial writes or a failed checkpoint can safely replay. An idle receiver avoids rewriting an unchanged checkpoint. Errors on the state lane do not stop withdrawal checks.
4. When both lanes have caught up in the same generation, the next withdrawal request may include `wait: {epoch, state}`. These fields carry the neighbor's original database epoch and the local position already processed on its state lane. The server can wait up to six seconds. Waiting alone does not advance progress. Even an empty withdrawal response leads to a state check. Neighbors that support only direct requests use slower polling.
5. If the source database changes generation, start again at position zero and retain known withdrawals and higher versions. A new generation never authorizes a new identity.

The local directory checkpoint uses its database epoch directly. For a neighbor, the local checkpoint's `epoch` binds the verified node signing key to a digest of the remote database epoch. This binding survives restart. The receiver sends numeric positions to the neighbor and, when waiting, the neighbor's own epoch. It never sends the local identity binding.

Initial trust depends on the approved origin and secure transport. Once a complete checkpoint is durable, reopening the receiver checks the same identity. If the signing key changes, keep the existing progress and back off until the operator verifies the change separately. Never rotate the key automatically or delete the database to bypass the check.

## Propagation and failure cases

A pair publishes a signed public post. A local mesh index ingests it. An approved intermediate node and then a search node each pull it over their own configured inbound links. Repeated items in a loop merge idempotently. Once caught up, the loop produces no continuing stream of new entries.

If a link breaks, keep its checkpoint and catch up on withdrawals first after reconnection. An expired card, wrong site, key change, redirect, malformed batch, forged signature, single-directory original or exceeded limit cannot advance that batch. Failure at one source must leave the other sources free to proceed. Runtime statistics contain local aggregates only, with no addresses, post text or credentials.

## Work and resource limits

Run one receiver per index. The local source and each neighbor advance independently without an unbounded queue. Each neighbor has one connection pool and at most one request in flight, for at most eight concurrent neighbor requests per site. Connections use the approved origin directly. They ignore redirects, environment proxies, endpoints supplied in replies and candidate addresses. The receiver rechecks the node card after expiry, disconnection or a failed request, and before merging a batch containing new items.

| Resource | Bound |
| --- | --- |
| Batch | At most 32 items. Yield the event loop every four merges. |
| Response headers | 8 KiB |
| Manifest or withdrawal body | 64 KiB each |
| State batch body | 2 MiB |
| Encoding | No compression. Strict UTF-8, integer and duplicate-field checks. |
| Sustained inbound rate | About 2 MiB/s per link, paced by the body bytes received in each round. A single round may burst. |
| Receive buffers | Up to 16 MiB for eight simultaneous state batches. Budget separately for parsed objects, signature checks and index memory. |

The local receiver checks both lanes every 150 ms when idle and waits 50 ms when catching up or after processing changes. A neighbor request has a total deadline of 1.5 seconds, or 7.5 seconds with `wait`. Allow 50 ms between rounds after an update or a completed wait. Immediate empty replies increase the interval from 100 ms to one second. If a neighbor rejects `wait` with HTTP 400, use direct requests for 60 seconds before trying a wait again.

Failures trigger backoff per source or on the state lane, doubling from 250 ms to 15 seconds. No retry copies accumulate during backoff. Resume from durable progress when service returns. `stop()` cancels outstanding requests and timers, waits for running work to exit and releases connections. Repeated calls are safe.

### Local diagnostics

`stats()` is for local diagnosis only.

| Field | Meaning |
| --- | --- |
| `state` | `starting`, `waiting`, `backlog`, `retry` or `stopped` |
| `sources`, `retrying` | Total sources including the local pair if configured, and the number in backoff |
| `requests`, `cards`, `bytes` | Requests including manifests, manifest requests alone, and response body bytes read |
| `batches`, `items` | Completed batches and the items in them |
| `failures`, `resets` | Failures and resets after generation changes |

Empty batches and duplicate paths can contribute to these counts. They cannot establish network-wide coverage, agreement between original directories or successful message delivery.

### Planning estimates

With 100,000 monthly active users, 20,000 daily active users and 110,000 active posts averaging 2 KiB each, one copy of the originals takes about 215 MiB. Add space for signatures, state and indexes. At 2,000 new posts a day, each inbound link carries about 3.9 MiB of new text per day. Count redundant paths, edits, withdrawals and idle polling separately. Roughly 5,544,000 daily search and verification operations use other interfaces.

An idle link where the gateway waits the full six seconds takes about 14,281 rounds or 28,562 change requests per day. Two empty response bodies measured 171 bytes together, implying about 2.33 MiB of response bodies per day. Request bodies, headers in both directions, periodic card checks, TLS, early returns and retries cost extra. A gateway that responds immediately with no changes may still see about 172,800 change requests a day after polling slows. Choose the number of neighbors with these costs in mind.

If backlog persists, measure the workload before adding index capacity or sharding by pair. Do not skip older changes, treat an unverified copy as confirmation from the original pair or widen the list of approved neighbors.

## Local checks

Run `node --test mesh/test/*.test.mjs` from the `network-116` source tree with Node 24. This part of the runtime bundle needs only `index.mjs`, `wire.mjs` and `README.md`, plus the shared core and index supplied by the server bundle. Section 12 of protocol 116 builds on the two-lane recovery, strict JSON checks and direct transport in the earlier `sync` module. The mesh receiver verifies each source, cross-pair original and checkpoint independently.

One local run passed 20 tests. Three actual gateways in one process used separate temporary index databases. A local pair's post became searchable two hops away in about 295 ms. Sequence numbers stabilized after the loop caught up. The last receiver stopped before a withdrawal. On restart it took about 122 ms to remove the old hit there.

Another run measured an idle wait of about 6,009 ms and shutdown cancellation of about 0.3 ms. Reading 32 heavily escaped originals from different pairs, a node card and an empty withdrawal batch took 1,090,159 bytes. Tests also covered eight neighbors in parallel, signing key changes across file reopen, generation changes, evidence validation, failed checkpoints, timeouts and compatibility with neighbors that do not support waiting.

These timings apply only to local synthetic paths. They exclude cross-region operation, all-day traffic, sustained load at 110,000 records, real participants and the end-to-end time from a stranger's first discovery through paired verification and communication.
