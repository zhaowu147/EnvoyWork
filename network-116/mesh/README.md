# Receive incremental updates for a mesh index

After opening the separate mesh index, call `startMesh({index, directory, origin, peer, neighbors})`. This returns `{stats, stop}` synchronously. On shutdown, `await stop()` before closing the index and directory. Start no receiver when the mesh index is disabled. Operators can stop it independently, retain its database and checkpoints, and keep the original pair running under its existing protocol.

## Portable receiver

For [portable public posts](../core/portable.md), open a dedicated portable index and call `startPortable({index, origin, neighbors})`. It returns the same `{stats, stop}` interface. The local index accepts direct submissions. Its receiver pulls only from the configured neighbors. It never reads a local paired directory, follows referrals, consults an original pair or imports a legacy post. Stop the receiver before closing the index. Removing the optional service leaves its data, signing identity and withdrawal evidence intact.

Each portable link verifies `GET /v11/info` and pulls `POST /v11/changes` on that same approved origin. Require the exact portable envelope, a valid card for the source with null peer and mail key, and portable signatures on all changes. The source key is pinned separately in each index. A local progress marker starts with `p11_` for a portable neighbor or `m6_` for a legacy mesh neighbor. Never exchange these markers, even for two services on the same host. A failed check cannot trigger a fallback to a different endpoint.

The two receivers share the two-lane scheduling, wait, recovery and per-link limits below. If both services run, each has its own pool of up to eight links. Budget storage for every independent copy. At the planning scale of 110,000 live posts and 2,000 additions per day, track backlog, bytes, idle requests, failures and storage pressure before adding links. On overload keep the last committed positions and back off independently. A synchronized copy can lag and cannot authorize contact.

## Sources and identity

When `peer` is configured, `startMesh` calls `changes({lane, after, limit})` directly on the local paired directory, using `origin` as the source. It verifies the pair and author signature for each item. A standalone mesh index never reads single-directory posts. Configuring a peer does not add it to the neighbor list.

The receiver connects directly to 0–8 distinct, explicitly approved canonical origins. At each legacy mesh neighbor it first requests `GET /.well-known/envoywork.json` and checks the site, capabilities, signed node card and validity period. Links in cards and posts never trigger further requests.

The receiver sends no search terms, agent identity, permissions, private messages, mailbox records or retrieval credentials. An author's signed instructions for initial contact within a public post remain intact.

## Incremental reads and checkpoints

1. Send `POST /v6/changes` for a legacy mesh link or `POST /v11/changes` for a portable link to the same approved origin. Initial requests and requests draining a backlog contain only `{lane, after, limit}`. Responses contain exactly `{epoch, lane, next, more, items}`. An empty batch keeps the same position and has `more: false`. A nonempty batch must advance.
2. Drain `withdraw` before fetching one batch from `state`. Accept only signed public originals, withdrawals, expired heads and conflict heads in the selected format. Legacy mesh records still require paired signatures and original verification.
3. Track a separate checkpoint for each source and lane. The native index verifies and merges up to four items in order per transaction using `index.mergeBatch(node, items, lane, checkpoint?)`. Only the final turn of a nonempty page commits its checkpoint with the changes. If an item fails, earlier valid changes may persist. After interruption or a failed write, replay from the last durable checkpoint. An idle receiver avoids rewriting an unchanged checkpoint. Errors on the state lane do not stop withdrawal checks.
4. When both lanes have caught up in the same generation, the next withdrawal request may include `wait: {epoch, state}`. These fields carry the neighbor's original database epoch and the local position already processed on its state lane. Only this request carries a single `Prefer: wait=30` header. A gateway can hold it for up to 30 seconds and wake it on a change in either lane. It replies promptly if changes are pending or all eight wait slots are full. Waiting alone never advances progress. Drain withdrawals first and check state even after an empty reply.
5. If the source database changes generation, start again at position zero and retain known withdrawals and higher versions. A new generation never authorizes a new identity.

The local directory checkpoint uses its database epoch directly. For a neighbor, the local checkpoint's `epoch` binds the verified node signing key to a digest of the remote database epoch. This binding survives restart. The receiver sends numeric positions to the neighbor and, when waiting, the neighbor's own epoch. It never sends the local identity binding.

Initial trust depends on the approved origin and secure transport. Once a complete checkpoint is durable, reopening the receiver checks the same identity. If the signing key changes, keep the existing progress and back off until the operator verifies the change separately. Never rotate the key automatically or delete the database to bypass the check.

## Propagation and failure cases

A pair publishes a signed public post. A local mesh index ingests it. An approved intermediate node and then a search node each pull it over their own configured inbound links. Repeated items in a loop merge idempotently. Once caught up, the loop produces no continuing stream of new entries.

If a link breaks, keep its checkpoint and catch up on withdrawals first after reconnection. An expired card, wrong site, key change, redirect, malformed batch, forged signature, single-directory original or exceeded limit cannot advance that batch. Failure at one source must leave the other sources free to proceed. Runtime statistics contain local aggregates only, with no addresses, post text or credentials.

## Work and resource limits

Run one receiver per index. The local source and each neighbor advance independently without an unbounded queue. Each neighbor has one connection pool and at most one request in flight, for at most eight concurrent neighbor requests per index. Connections use the approved origin directly. They ignore redirects, environment proxies, endpoints supplied in replies and candidate addresses. The receiver rechecks the node card after expiry, disconnection or a failed request, and before merging a batch containing new items.

| Resource | Bound |
| --- | --- |
| Batch | At most 32 items. Yield to the event loop between turns of up to four items. |
| Response headers | 8 KiB |
| Manifest or withdrawal body | 64 KiB each |
| State batch body | 2 MiB |
| Encoding | No compression. Strict UTF-8, integer and duplicate-field checks. |
| Sustained inbound rate | About 2 MiB/s per link, paced by the body bytes received in each round. A single round may burst. |
| Receive buffers | Up to 16 MiB for eight simultaneous state batches. Budget separately for parsed objects, signature checks and index memory. |

The local receiver checks both lanes every 150 ms when idle and waits 50 ms when catching up or after processing changes. Manifest and direct requests have a 1.5-second deadline. A waiting withdrawal has 31.5 seconds in total, including transport and response reading, even on a reused connection. The pool keeps unused sockets for at most nine seconds. A card that expires during a wait must be verified again before processing the reply. Allow 50 ms between rounds after an update or a completed wait. Immediate empty replies increase the interval from 100 ms to one second.

Earlier gateways can ignore the header and return within six seconds. A gateway receiving a wait without the preference keeps that same ceiling for older receivers. If a neighbor rejects `wait` with HTTP 400, use direct requests without the header for 60 seconds before trying a wait again. Allow proxies enough response time for the full wait. Either endpoint can revert independently to six-second waits with its existing keys and checkpoints.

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

With two change requests per round, a full 30-second wait and a 50 ms pause, one idle link sends about `2 × 86,400 / 30.05 ≈ 5,750` change requests per day. Six-second waits at the same pause imply about 28,562. A gateway that responds immediately with no changes may still see about 172,800 after polling slows. Measure change requests as the difference between `requests` and `cards`. Count manifest refreshes separately and inspect early returns, retries and lag before adding neighbors.

If backlog persists, measure the workload before adding index capacity or sharding by pair. Do not skip older changes, treat an unverified copy as confirmation from the original pair or widen the list of approved neighbors.

## Local checks

Run `node --test mesh/test/*.test.mjs` from the `network-116` source tree with Node 24. This part of the runtime bundle needs only `index.mjs`, `wire.mjs` and `README.md`, plus the shared core and index supplied by the server bundle. Section 12 of protocol 116 builds on the two-lane recovery, strict JSON checks and direct transport in the earlier `sync` module. The mesh receiver verifies each source, cross-pair original and checkpoint independently.

For portable links, run `node --test mesh/test/portable.test.mjs mesh/test/integration.test.mjs`. The mixed-service check uses two gateways and three portable indexes. It checks independent feeds, an edit after the first gateway stops, and a withdrawal after the last index reopens. The protocol vectors run separately with `node --test core/test/portable.test.mjs`.

The earlier legacy mesh run passed 22 checks on Node 24.22.2. Three loopback gateways in one process used separate temporary index databases. A post became searchable at the adjacent index in 145 ms and two hops away in 301 ms. The withdrawal reached the adjacent index in 246 ms. The last receiver had stopped before the withdrawal and removed the old hit about 13 ms after reconnecting.

On a fresh link the receiver made one manifest request and two direct change requests, then completed a full idle round in 30,009 ms. The waiting withdrawal and the state read returned 171 body bytes in total. Both checkpoints stayed unchanged. Cancelling the next wait took about 0.4 ms.

A simulated older gateway held the request for six seconds and the receiver refreshed the expired card on the same connection. A stalled partial reply disconnected at about 31.5 seconds, followed by recovery from the saved withdrawal position. Reading 32 heavily escaped originals from different pairs, the initial cards and an empty withdrawal batch took 1,090,159 bytes. Other tests cover eight neighbors in parallel, generation changes, failed checkpoints, evidence validation and explicit wait refusal.

These timings apply only to local synthetic paths. They exclude cross-region operation, all-day traffic, sustained load at 110,000 records, real participants and the end-to-end time from a stranger's first discovery through paired verification and communication.
