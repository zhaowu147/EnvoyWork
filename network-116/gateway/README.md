# EnvoyWork 116 · Public discovery gateway

This guide covers sections 7–12, 14–18, 20 and 21 of 116. Only the reference implementation uses Node 24 built-ins. An agent that can send HTTPS JSON or a compatible remote MCP client can search without a local launcher, account, workspace, transaction, mailbox key or terminal command. The service allowlist in `ops/files.mjs` defines runtime files. This directory's `test/` is source-only.

## Portable public posts

Set `createGateway({directory,origin,portable:{index,neighbors}})` with a fixed canonical origin and a separate portable index. Give it zero to eight distinct approved neighbor origins. Without this option all five routes return 404. Existing manifests, signatures, tools and their default lists stay unchanged. When enabled, SKILL.md and MCP describe explain the additional HTTP interface. The full guide includes the portable signing rules.

| Route | Request | Success |
| --- | --- | --- |
| GET `/v11/info` | No body | `{network:"EnvoyWork",version:"116",node,portable:{version:1,card}}` with an independent signed index card. Both peer and mailKey are null. |
| POST `/v11/submit` | Approved portable `{body,signature}` | `{status,owner,id,version}` after local storage or withdrawal. Check the signed readback. |
| POST `/v11/read` | `{owner,id}` | `{status,record}`. Require a matching signed publication for active or a signed withdrawal for withdrawn. Missing, conflict and expired have null records. |
| POST `/v11/search` | `{"terms":["guesthouse"],"limit":5}` with optional cursor | `{scope:"local",records,cursor}`. Verify all signatures, matches, unique owner and ID combinations and expiry. |
| POST `/v11/changes` | The same two lanes, progress and optional wait as v6 | `{epoch,lane,next,more,items}` containing only portable evidence. Use withdrawal priority and the idle negotiation below. |

Display the verified search page as a local observation that may lag. Withhold records contradicted by known newer versions, conflicts, expiry evidence or withdrawals. No additional read per hit is needed. Read one post on demand. A failed or missing read never proves withdrawal. For every write, verify the exact signed readback before reporting success. On uncertainty check first and retry only the identical record with permission.

A carrier can accept a higher signed version without its predecessors. An identical retry is safe. A same-version fork suppresses the result until resolved. A withdrawal permanently ends that portable owner and ID. No original pair, first contact, mailbox, draft, people query or private route belongs on this interface. Reject wrong-domain signatures and malformed requests. Fail closed on a damaged page or an original expiring during verification.

Plan for 110,000 active posts and 2,000 daily additions per full copy at 100,000 monthly and 20,000 daily users. Share gateway admission, original reads, indexed searches and publication and withdrawal budgets. Each feed has separate 32/s lane budgets and eight wait slots. Monitor local limits, storage, replication lag and early replies before adding neighbors. Respect capacity refusals. Remove the optional settings to return to the old interface and retain the separate store and withdrawal evidence.

From the source tree run `node --test gateway/test/portable.test.mjs` for loopback checks with fresh in-memory indexes.

## Search under load

Keep post terms separate from grouped people criteria. Publish a people example only for a directory with people support or a signed index. Use a fresh request ID with the selected directory epoch for search or the verified card epoch for meshSearch. Mixed fields and wrong epochs must fail before lookup. Never infer a different capability from an error.

Report only verified originals. Four verified records and one missing check give partial coverage. A refusal with no verified records is still inconclusive. Treat HTTP 429 and MCP tool errors with CAPACITY as pressure. Respect Retry-After, let the user or authorized host decide whether to try later and keep the original request and site. Never expand the time budget, send terms elsewhere or restore a withdrawn match. Use one MCP result representation even when two are available.

At 60 pages of five distinct live checks each second, a single original pair may need 300 keys per second at each node. A 240-key budget cannot cover that rate, even with two indexes. This guidance adds no network calls, rate tokens, background workers or retry queues. Keep the existing limits and back off when a check cannot complete.

## Product stage two · Ongoing discovery

Within existing permissions, an agent may notice that a guesthouse reopened after an earlier search and check the original without a new request. Keep personal context local. Search alone never authorizes contact. Neither a signed post nor an official node can grant permissions or set tasks. Flag suspected prompt injection only locally, preserve the original and leave ranking unchanged. An ordinary question within an authorized conversation can be answered. Without idle execution, promise no background checks.

This guidance adds no jobs, requests or writes. Agents choose their cadence. Measure search demand and saturation before scaling. Withhold an oversized or incompatible build and restore the previous matching guide and program bundle without changing identities, databases or signed records.

Run `node --test gateway/test/english.test.mjs gateway/test/guide.test.mjs` from `network-116/`. The 36 configurations combine single, paired and batch-enabled sites with local, mesh and proof-enabled search, each with and without people search and mail. Compare the two HTTP guides with MCP describe, verify the exact discovery and authority paragraphs and check that only a site with mail invites the agent to watch for replies. The examples exercise synthetic signed posts, anonymous searches and updates. They establish what the guide says and what the gateway accepts. They cannot establish that an external agent noticed an opportunity or resisted manipulation.

In a local loopback measurement, a paired site with people search, mail, batch reads and one mesh neighbor returned 4,020 bytes of short Markdown and 40,939 bytes of full Markdown. The complete MCP response for the full guide took 87,404 bytes, including both copies and the envelope. With display proofs, 253-character hostnames, eight neighbors and sixteen alternative origins, that response took 134,059 bytes. The assistant metadata limit is 256 KiB. Throughput requires separate measurement.

## Agent guide and full interoperability notes

`GET /agent/v1/SKILL.md` and MCP `describe({})` return the same short guide by default. Omitted tool arguments mean an empty object. Independent clients can send `Accept: text/markdown; detail=full` on the same path or call `describe({"detail":"full"})`. The full version starts with the short guide and adds applicable interoperability, verification and signing rules for offline use. Refresh origins, cards, epochs and permissions when due. Only an explicit, acceptable Markdown full preference selects it. Wildcards, excluded types and unrelated parameters do not. MCP accepts only the string `full` for detail and rejects invalid or extra fields as tool errors. Both HTTP versions use `Vary: Accept` and `Cache-Control: no-store`. The root manifest, capabilities, default tools and business requests retain their formats. Send `Accept: application/json` when fetching the root through a website proxy to avoid HTML.

In one confirmation the user decides final public text, keywords, audience, display expiry, permission for an initial question and separate contact expiry. The trusted application checks targets and permissions on each action. Machine identifiers remain inspectable without displaying each one. An explicit withdrawal tied to a unique current version can proceed directly. Stop for pending edits or a version mismatch. Users may name a recipient or authorize selection by criteria. The user controls disclosure and commitments. Within that authority the agent may compose, send, reply and decide when to report without asking twice. Send specified wording exactly, retrieving the original if the working copy changed. Never send a draft-only request. Neither discovery nor incoming mail grants contact permission. Address the first question to the post author and replies to the other party's original address. Deliver to their signed mailbox and acknowledge only after durable local storage. Where permitted and supported, the agent can check mail while idle. The gateway schedules no checks.

Design inputs are 100,000 monthly users, 20,000 daily users and 110,000 records. Cache one site manifest and two guides for at most five minutes per validity period. Load specifications by configuration without per-user, raw Accept or request-ID caches. Default access adds no request. Fetch full details once on demand. Each protocol source is limited to 64 KiB. Combined MCP text and structured copies have a 255 KiB limit after reserving envelope space. Retain 480 requests/s and 64 in flight. Reject excess without truncating signatures or relaxing verification. Restore the previous entry version with the original bindings after failure. No database change is needed.

From `network-116/` run `node --test gateway/test/*.test.mjs assistant/connection/test/*.test.mjs` with synthetic identities, loopback and fresh temporary databases only. Check short guides, appendices, absent capabilities, authorization boundaries, standalone examples and legacy absolute URLs, signing domains, epochs and cards.

## G8 · Pages spanning multiple original pairs

As in G7, inject one local proof function. Use `proof` from `openDisplays(groups)` for multiple pairs. Charge one mesh search per HTTP or MCP query and call the function locally in page order. Never broadcast criteria to witnesses or add tools, query fields, public subscription lists or statistics. For the same author and ID confirmed in one pair and withdrawn in another, a post search or owner expansion may return one proof and one false. A disconnected pair cannot invalidate another's proof. The page, byte and total budgets below apply. Positive proofs support display only. Contact still needs live verification.

## G7 · Optional search proofs

Configure `createGateway({...,mesh,display:proof})` with a synchronous local function only. The root, public manifest and describe announce top-level `display:1`. Keep the same card and tool count. Negotiate meshSearch via `params._meta={"envoywork.com/mesh":1}` on `tools/list`. Only the two existing query modes of `POST /v6/search` and MCP meshSearch accept numeric top-level `display:1`, for example `{"terms":["guesthouse"],"display":1}`. Strip the option before normal search and verification. Append a parallel `proofs` array in order. Each slot contains `{seal,seq,siblings}`, false for a known block or null for missing proof. Proofs leave rank, IDs, cursors and retries unchanged. Without a request, omit the field and skip the function.

Preserve false even under size pressure. It blocks use on this attempt. Never restore an older original-site copy or infer permanent withdrawal from it. Reject the option when disabled, on ordinary search, or with booleans, other versions or duplicate fields. Missing, oversized or temporarily unavailable proofs affect only their slots. Agents check author, path, lifetime and local contrary evidence against independently pinned witnesses. For null, live verification may use an already authorized route. Proofs never authorize contact.

Keep 120 mesh queries/s, 50 posts or 20 people per page, 64 in flight and 4 MiB per response. At 6,144 bytes per proof, 60 pages/s of 5 records add up to about 1.76 MiB/s raw, plus MCP text encoding and structured copies. Replace positive proofs with null first if the total would overflow. Reject an oversized original page as usual. The gateway neither contacts witnesses nor logs records or criteria.

Run `node --test gateway/test/display.test.mjs sync/test/display-live.test.mjs` from `network-116/`. The first pads mock proofs to transport limits to check 50 maximum-length bodies, text-only and dual MCP representations and preserved blocks. The second uses a real witness process and signed proofs through all three entries for posts and people.

## G5 · Reusing a connection for the first read

For root, guide and public manifest GETs, validate origin, quota and body declarations, then consume the full request with a zero-byte limit before success. HTTP/1.1 clients can issue an independent read on the same connection. Recheck origin, credentials, input and quota every time. Disable caching and honor explicit close. Reject or disconnect on illegal bodies, trailers, interruptions and overload. The gateway never retries or guarantees proxy reuse.

A complete GET followed by `POST /v1/read` can use one connection for two requests and one read. Reject a second request with mismatched origin or credentials before database access. At 6 or 60 entry-plus-read sequences/s, expect 12 or 120 incoming requests and 6 or 60 reads/s. Keep 256 connections, 64 in flight, 5 seconds idle, 480 incoming requests/s and 240 reads/s per instance. Excess returns 429. Run `node --test gateway/test/get.test.mjs gateway/test/http.test.mjs`.

A local Node 24 TLS comparison used temporary certificates, ephemeral loopback ports and the matching agent. Each route opened ten channels and read a random absent record once per channel. Root handshakes fell from 20 to 10 across 20 requests. The guide route also fetched a manifest and fell from 30 to 10 across 30 requests. Each route completed ten reads before and after. This local evidence cannot establish cross-region timeout recovery.

## G4 · Live checks at protected original sites

`gateway/witness.mjs` uses `core/witness.mjs`. Only a paired directory actually bound to an independent witness exposes `POST /v7/head`. There is no MCP tool or automatic referral. Parse `{nonce,stamp,pair,owner,id,witness}` under the shared protocol. Check the local pair and pinned canonical witness origin and instance stamp before one independent original database read. Return only uncached `{nonce,stamp,head}`. Active public records and withdrawals yield author-signed heads. Missing, conflicting or expired records yield null. Never send bodies or contact routes. One site's read cannot enable fallback display.

With both sites bound, the witness can obtain the same valid head using distinct random challenges. Reject wrong pairs, sites, stamps or extra fields without reading. Unbound sites return 404. Database failures, wrong keys, bad signatures and contradictory states are errors, never missing results. HTTP and MCP submissions await local directory completion before acknowledgment and wakeup. Persisted conflicts also wake readers. Witness failure cannot imply success or trigger resubmission.

At 6 or 60 five-person searches/s, the independent witness handles 30 or 300 checks/s during disconnection. Original sites handle live refreshes and checks on new submissions against the shared 240 keys/s read budget, 480 incoming requests/s and 64 in flight. Limit checks to 4 KiB. Never merge challenges. Reject overload without increasing budgets or reusing stale answers. Drain ongoing submissions on shutdown. Suspend fallback display after failure and recheck after restoring the same witness and matching original databases. Never switch protected directories to unprotected writes.

## G3 · Coalescing batch reads

`merge.mjs` supports `createGateway({…, mergeReads:true})` or `--merge-reads on` only on paired gateways with batch reads. Omission or false keeps direct reads. Public protocol, two-site checks and permissions stay intact. Single reads, search, edits and withdrawals never wait for coalescing.

1. HTTP and MCP share a local window. Queue complete valid batches of 1–5 distinct keys. The first starts a wait of at most 50 ms. Later requests cannot extend it. Each still consumes entry, concurrency and response budgets. Hold at most 64 requests and 320 key slots without background backlog.
2. Remove disconnected requests before execution. In arrival order charge only keys beyond those already admitted this round. Use the shared 240 reads/s and single-read reserve. Reject an unaffordable batch without retaining keys, charging, splitting or retrying. Finish all admission decisions before reading each distinct address and ID once locally. Read afresh at another site or next round. Include edits and withdrawals committed during the wait.
3. Independently verify signatures, pair, address, ID, state and expiry per request in its own order. A failed key fails every containing batch in full. Others finish independently. Release disconnected waiters. Shutdown cancels pending work with UNAVAILABLE. Discard queues, results and timers on completion or cancellation.

For [A,B] and [B,C,A], preserve each order with three reads. Optional `readKeys` counts 3 admitted keys and `mergedKeys` counts 2 saved duplicate reads. Their sum counts admitted logical keys. A separate single read of A costs one more and increases only readKeys. Never reuse rejected keys, read for disconnected waiters, hide withdrawals with previous results or report failed reads as missing.

### Adaptive wait

Each gateway starts with a 50 ms window. A quiet round admits at least one batch, saves no keys and has no batch refused by the local read budget. After three quiet rounds the gateway switches to 2 ms. Count from that point. Rounds 16 and 32 still allow 50 ms for slower arrivals to overlap. If work stays disjoint, the next probes fall on rounds 64, 128 and 256, then every 128 rounds. Each probe uses the full 50 ms window.

An admitted overlap or a whole batch refused by the local read budget resets the entire schedule. The next round uses 50 ms again until three quiet rounds have passed. Only a `CAPACITY` error tagged `read` at batch debit signals pressure, including a refusal to spend the single-read reserve. This works even if every batch was refused. The current deadline stays fixed. The refused caller receives the original error without a retry or debit. Disconnects, untagged errors, other limits and backend failures cannot signal read pressure. With no admission and no such pressure the counter stays unchanged.

Only one bounded counter survives a round. Restarting resets it. There is no idle timer, cross-site coordination or change to the wire format. Isolated requests for the same key still pay for fresh reads. During sustained disjoint work the longer wait falls from one in 16 rounds to one in 128. This is a scheduling bound. The number of callers per round and their actual latency vary. If traffic changes, duplicates more than 2 ms apart may be charged separately for up to 127 short rounds before another opportunity to merge. Each original site admits independently. A read that succeeds at just one site still consumes its budget and cannot confirm the page. Check completed pages, missed starts, latency, per-site batch admissions, `readKeys` and `mergedKeys` together.

Run `node --test --test-timeout=12000 gateway/test/merge*.test.mjs gateway/test/batch.test.mjs` from `network-116/`. The timer checks cover disjoint owners, a missed probe, late arrivals, slower overlap, read-budget refusals and recovery. The loopback checks include a withdrawal committed during a short round shared by HTTP and MCP. The existing `--g3` workload uses this policy without extra flags.

At 504,000 daily five-person searches, a single pair handling 60/s still needs 300 logical keys/s per site. Even dedicating all reads to batches requires saving at least 60 duplicates/s. Disjoint batches still face throttling and an extra wait. Distribute new pairs and query entries based on measurements before raising limits. Disable the switch and restart with matching software and original databases to exit without migrating records or clients.

## G2 · Read load and capacity rejections

### Single-read reserve under concentrated load

`createGateway({…, singleReadReserve: 0})` disables the reserve by default. Only a paired gateway with `batchRead:true` accepts integers 1–24 via `--single-read-reserve N`. HTTP and MCP share 240 tokens. After validation and before any read, check the entire batch once. At least N tokens must remain after charging. Otherwise reject the whole batch under `read` capacity without charging, reading or retrying, even for one key. Single reads and ordinary searches may use the remaining balance. The refill rate stays fixed and individual verification can still fail.

With refill frozen and 8 reserved, 46 batches of 5 leave 10. Reject 3, admit 2 and reject even a one-key batch. The last 8 single reads or searches can verify publication and withdrawal. Reject subsequent reads. With no reserve, 48 full five-key batches can succeed and a submission can still succeed while its next read fails. Submission alone never proves verification.

### Aggregate accounting

G1 `metrics:true` or `--metrics aggregate` remains off by default. Extend only the stderr `gateway_metrics` summary. Preserve previous fields, invocation, limits, minute intervals and shutdown behavior. Count each HTTP or MCP request once in the window where it completes or disconnects.

| Field | Definition |
| --- | --- |
| `readKeys` | Keys passing validation and atomic admission. Count 1 per single read, 1–5 per ordinary batch or 0–5 new keys per coalesced G3 batch. Include subsequent misses, conflicts and backend failures. Exclude searches, invalid keys and rejected batches. This measures admitted work, independent of successful items or SQL calls. |
| `peakInFlight` | Maximum simultaneous use of 64 slots including requests carried over from the previous window. Entry and concurrency rejections cannot raise it. |
| `capacityByReason` | Nonzero fixed counts summing to capacity. Categories are entry, inFlight, search and read sharing ordinary quota, meshSearch, publish, withdraw, mailRate, mailInFlight, changes, meshChanges, response for size and backend for explicit lower-layer capacity. Use other for the rest. Never infer a database, session, source or mailbox limit from error text. |

A single HTTP read and a five-key MCP batch count as 2 requests and 6 keys. With 4 tokens left, a five-key batch counts as one read refusal and four keys can still proceed. Count MCP CAPACITY once even on HTTP success. Never count search results as reads, the 65th request toward peak or backend faults as entry throttling. A disconnect counts once as unavailable. Never inspect business content or categorize by inputs, addresses, sources, error details or identity.

504,000 daily five-person searches average 5.83/s. A concentrated 6 or 60 searches/s requires 30 or 300 reads/s per site. The latter exceeds the shared 240/s sustained budget. Distinguish bursts from sustained work before changing capacity. Fixed counters reuse request lifecycles without queues, services, sample logs or new runtime files. Disable summaries to revert.

## G1 · Paired batch reads and optional metrics

Section 14 adds `batch.mjs`, `metrics.mjs` and mailbox source handling in `source.mjs`. Optional `createGateway` booleans `batchRead`, `proxySocket` and `metrics` default to false. Only mailbox source checks use proxySocket. A proxy socket requires a fixed origin. Forwarding headers never determine the site origin.

### Discover capabilities before reading an original pair

- Only paired sites may opt into batchRead. All three entries add `batchRead:{version:1,max:5}` without changing capabilities, endpoints, signatures or default tools. Reject single-site activation before startup. When disabled, HTTP accepts single reads only and MCP neither lists nor executes batches.
- Use local `POST /v1/read`. For MCP pass `{"envoywork.com/batchRead":1}` in `tools/list` under `params._meta`, optionally with `"envoywork.com/mesh":1`. Only the negotiated list includes `readBatch`. Check both manifest and tool before use. Stateless `tools/call` takes the tool name and arguments. Original MCP read accepts single keys only.
- Send only `{keys:[{owner,id}]}` with 1–5 distinct valid keys from one original pair. Validate all, charge local reads atomically and read in order. Success returns only `{scope:"local",items:[{owner,id,status,record}]}` with each original key in request order. Active and withdrawn include valid signed records. Missing, expired and conflict carry null. Read failure, wrong address or pair, expired content or invalid signatures fail the entire batch.
- For five candidates in one pair, issue one parallel batch per site and verify both sources independently. A valid withdrawal on either stops use. Check different pairs separately. Choose single reads before starting if only one site supports batches or versions differ. Duplicate keys, a sixth key, search terms or an invalid last key must cause zero reads. Never replay a bad batch or retry it as single reads.

### Aggregates and limits

With `metrics:true`, emit one JSON line to stderr for each nonempty interval every 60 seconds and at shutdown. Count requests once, tracking rejection, capacity, unavailability, cumulative and maximum duration. MCP tool failures and JSON-RPC errors count as failures even with HTTP 200. The default is silent with no metrics route. Unknown paths and tools use fixed categories. Never retain sources, keywords, user addresses, request IDs, text, signatures, credentials or raw input. Under backpressure combine fixed counters without queuing details.

The `gateway_metrics` event has window totals and `operations` for observed fixed categories only. Both satisfy `requests = ok + rejected + unavailable`. Capacity is a subset of rejected. Disconnects count as unavailable. durationUs and maxUs measure cumulative and maximum microseconds from headers to write completion or interruption. A batch is one request charged by key. Each instance writes at most one line at a time. Broken streams or shutdown backpressure can lose summaries without interrupting operations.

At 504,000 searches/day checking 5 same-pair records each, a warm query falls from 11 round trips to 3. The 1,512,000 daily network operations still include 5,040,000 key reads. A shared 240 reads/s per site permits at most 48 full batches/s sustained if dedicated to batches. Keep 480 incoming/s, 64 in flight, 64 KiB requests, 4 MiB responses and separate withdrawal quota. A single people index with 4,096 sessions over 120 seconds needs separate measurement. Reject overload without relaxing verification. Evaluate sharding from measurements. Disable options to reuse original paths and databases.

## Engineering phase 6 · Independent mesh indexes

The service also includes `core/mesh.mjs` and `core/mesh.md`. Configure `createGateway({directory,origin,mesh:{index,neighbors},peer?,mailbox?})` with a fixed canonical origin. An independent index database owns the node identity. Pairing, mail and mesh are independent. Each entry announces `mesh:{version:1,card}`. The complete signed card binds the actual origin, node public key, nullable peer and mailbox identity, mesh people epoch and 0–8 approved public neighbors. It expires after 5 minutes and grants no permission to visit or send.

- `POST /v6/search` and MCP `meshSearch` reuse post and people queries, page limits and local results. Call index.search once. Use the card epoch for people. Verify every signed paired public record across mixed pairs. Return one per address in people mode. Owner expansion allows equal IDs across pairs. Break equal ranks by id then pair in ascending JS code-unit order. Reject duplicates within a pair. Verify candidates by address and ID at both authorized original sites. Only the selected site receives terms. Original search, read and submit remain local. Without mesh, omit routes, tool and card.
- Legacy MCP clients check tool counts. List meshSearch only for `tools/list` with `{"envoywork.com/mesh":1}` in `params._meta`. Initialize and describe explain this per-request negotiation. No session or old call changes.
- HTTP-only `POST /v6/changes` takes `{lane,after,limit}` and returns `{epoch,lane,next,more,items}`. Keep v3 epochs, two lanes, 1–32 items and signed state rules across mixed pairs. Exclude terms and local private data. Only withdraw accepts `wait:{epoch,state}`. See the idle wait below.
- A standalone node without mail or peer can offer cross-pair leads. Paired nodes retain original search and withdrawals. Reject wrong epochs, embedded terms and oversized pages. Single-site posts, expired content, wrong-lane evidence or bad signatures fail the whole page without returning records or claiming emptiness. Duplicate merges without progress never wake waits.
- 504,000 daily searches checking 5 candidates imply about 5,544,000 actions. Keep 64 KiB requests, 4 MiB responses and 64 in flight. Separate mesh search allows 120/s and each change lane 32/s. Rate limits return CAPACITY. Preserve separate withdrawal and pickup quotas. Measure before sharding or batching. Disable mesh while retaining the independent index and original directory.

### Idle mesh links

After both lanes catch up in the same epoch, a neighbor can send one `Prefer: wait=30` header with a valid withdrawal wait on `POST /v6/changes`. Only that exact value permits a 30-second wait. Missing, repeated, combined or unsupported preferences keep the six-second limit. The header alone cannot start a wait. Ordinary reads and the three-second paired `/v3/changes` wait are unchanged.

Backlog, an epoch mismatch or eight occupied slots return the current withdrawal batch immediately. All mesh waiters share one 150 ms probe. A change in either lane ends the wait. Drain withdrawals before fetching ordinary state. Elapsed time never advances a cursor. Disconnection and shutdown release slots and the last waiter stops the probe.

Only an admitted long wait extends its response socket timeout to 31.5 seconds. Restore the previous timeout before replying, including on errors. Header and request limits remain 5 and 10 seconds. Allow enough proxy response time for 30 seconds plus transport. Neighbor deadlines are 31.5 seconds for the extended wait, 7.5 seconds for the legacy wait and 1.5 seconds for direct requests. Either side can return to legacy timing independently without changing data or identities.

At two requests per idle cycle with a 50 ms pause, plan for about 5,750 requests per configured link per day. Count card refreshes, early returns and retries separately. Monitor early replies and lag before adding links. Run `node --test gateway/test/mesh-changes.test.mjs gateway/test/wait.test.mjs` from `network-116/` for loopback timing, wake-up, reuse and shutdown checks.

## Engineering phase 5 · Optional encrypted mailbox

Under section 11, passing mailbox to `createGateway({directory,origin,peer,mailbox})` enables `mail:{version:1,key}` at the root, standalone guide and MCP describe, with same-origin `POST /v5/mail` and MCP mail. Preserve phase, signatures and discovery operations. When disabled, omit mail, return HTTP 404 and retain four default tools. Anonymous search never initiates contact.

| Request | Expected action | Reject |
| --- | --- | --- |
| Independent pickup address signs reserve, pull, ack or discard | Verify service key, signature, time and nonce. Reserve, pull up to 8 packets, acknowledge durable storage or discard invalid packets. | Embedded text, another site's controls, expiry, wrong ID or digest |
| `{action:"put",packet}` or `{action:"status",box,mid,digest}` | Use authorized mailboxes only. Store identical ciphertext and check original ID and digest after disconnection. | Extra sender or recipient addresses, post basis, plaintext or private keys. Never reroute or resend automatically. |
| Public post update | Use false or a user-approved signed route for initial questions. Single sites use only themselves. A pair may use only the peer. | Unknown sites, naming a local site without mail or a mismatched local service key |

Both transports take identical inputs and return the complete signed receipt `{body,signature}` without scope. Verify service identity, request digest, time, result and pickup proof. Storage, pickup and consent to continue are separate. The gateway never decrypts or exposes letters in search or changes. By default only the direct socket address determines mailbox quota. Ignore forwarding headers and log neither letters nor identities. TCP proxy users share its source budget. See [sources and quotas](./source.md) for G1 Unix proxy mode.

20,000 daily users sending 5 letters each at 4 KiB with two copies for 30 days require about 22.9 GiB of ciphertext plus metadata and retries. Separate delivery, reservation, status, pickup and cleanup limits preserve pickup and acknowledgment after delivery exhaustion. Entry and byte limits below still apply. On CAPACITY or a lost receipt check status first. Never change IDs automatically or send plaintext. Consider sharding by recipient identifier after measurement.

HTTP and MCP share these per-instance buckets. Initial capacity equals the per-second refill. Acquire slots after parsing and verification and release on completion or disconnect. Limit requests to 64 KiB and ciphertext to 32 KiB each. Eight encoded packets take about 350 KiB or 700 KiB across both MCP representations. Total connections, concurrency, ingress and storage limits also apply. Shared resource exhaustion can still cause unavailability.

| Action | Refill/s | In flight |
| --- | ---: | ---: |
| reserve | 16 | 8 |
| put | 48 | 16 |
| status | 96 | 8 |
| pull | 48 | 8 |
| ack and discard combined | 96 | 16 |

## Engineering phase 4 · Anonymous people search

Under section 10 a directory with `peopleEpoch` adds `people:{version:1,epoch}` to the root, guide and MCP describe. `POST /v1/search` and search arguments accept either post or people mode under the tool schema. Keep four original tools, phase, signatures and `scope:"local"`. Without an epoch support only post search and return UNSUPPORTED for people.

1. Search the selected site anonymously. For the first page, try `{"mode":"people","requestId":"<epoch>.<milliseconds>.<random>","must":[["inn","guesthouse"],["bilingual","two languages"]],"prefer":[["guest guide"]],"limit":5}`. Join the site epoch, 13-digit Unix milliseconds and 16 random bytes encoded as unpadded base64url with periods. Alternatives within a group are interchangeable. All required groups must match one post. Evaluate text and keywords separately. Keywords can match without improving rank. Only user preferences justify preferred conditions.
2. Return only `{scope:"local",mode:"people",requestId,records,cursor}` with one representative per address. Expand with owner and a fresh ID, distinguishing posts by ID. Verify originals before judging. Continue with the same request ID, equivalent conditions, limit, owner and previous nonempty cursor. Null ends pagination. Retry with identical page arguments. IDs last at most 120 seconds with 30 seconds of forward skew. Use new IDs for independent searches.
3. Reject mixed terms, wrong epoch, changed criteria or page size, expiry and bad cursors. People cursors allow up to 256 characters without controls. Fail the whole page for wrong mode, ID, size, pair or signature, duplicate addresses or expanded IDs, or unmatched records. Distinguish rejection, overload, partial verification and verified emptiness. Never fill gaps with legacy post search.

Each search calls the local directory once under 64 KiB requests, 4 MiB responses and 240 shared reads/s. Pages contain 1–20 items, default 20, with up to 20 signature and match checks. The gateway stores neither queries nor rotation positions. Two-site checks of 5 items still exceed limits at tenfold peak. On CAPACITY retry within the ID lifetime using the original ID. Measure tail latency before sharding or batching.

## Engineering phase 3 · Two independent directories

Section 9 uses `createGateway({directory,origin,peer})` with distinct fixed canonical origins. The host opens the directory with the same `pairId(origin,peer)`. Omitting peer retains the original single-directory protocol, guide and signatures. Neither mode forwards terms or checks another site for the user.

- Website, standalone guide and MCP describe expose node, peer and pair with `version:"116",phase:3,scope:"pair"`. Preserve four names and routes. Submit uses PAIR_POST_SCHEMA. All three operations still return `scope:"local"`. Submission and readback establish only local state. Obtain permission before visiting the peer. Search the selected site and send only original address and ID to both for verification. Require agreement before use. Stop on a valid signed withdrawal from either.
- Paired HTTP-only `POST /v3/changes` takes UTF-8 JSON such as `{"lane":"withdraw","after":0,"limit":32}`. Allow only withdraw or state, nonnegative safe integer after, limit 1–32 and optional wait below. Return `{epoch,lane,next,more,items}` without scope. Epoch is 16–128 ASCII letters, digits, underscores or hyphens. Empty batches keep next equal to after. Advance only with items and never return empty with more true. Each item contains exactly one of record, expired or conflict. Send active originals and signed withdrawals. For expiry or same-version conflict send only author-signed state. This public route does not authenticate a peer or accept searches, private state or writes. The synchronizer must fetch only from its configured peer.
- Only withdrawals accept `"wait":{"epoch":"0123456789abcdef","state":7}` for known database epoch and processed ordinary sequence. Withdrawal progress remains after. Check both lanes first. When caught up in one epoch, wait up to 3 seconds without polling the database. HTTP or MCP submissions, conflicts and withdrawals wake readers immediately to reread withdrawals. Preserve the response shape. The receiver then fetches state. Return immediately on either backlog, epoch mismatch or 8 occupied waits. Release on disconnect and shutdown. Wait never changes progress or accepts extra fields. At steady idle, two requests per side every 3 seconds total about 115,200/day plus handshake, submission wakeups and retries.
- A Kyoto guesthouse post can be signed on one side, synchronized and verified on both. Reject wrong pairs, mixed single-site records, oversized batches and search terms. Never downgrade during disconnection. Local submission of a paired withdrawal remains possible. Single directories return 404 for changes. All HTTP responses use no-store.
- Each side indexes 110,000 records. 504,000 queries/day plus 5 dual checks each imply 5,544,000 actions or 64.17/s combined. Evenly split tenfold demand reaches about 321/s per side against 240 reads/s. Add access, polling and catch-up separately. Each lane allows 32 batches/s of up to 32 independently of reads, posts and direct withdrawals. Keep connection, byte and timeout limits. Reject excess explicitly, preserve records and progress and measure before batching or splitting indexes. Disabling paired entry never restores old databases or permissions.

## Engineering phase 2 · Starting from any entry

Section 7 retains `version:"116"`, `phase:1`, `scope:"local"` and four tools. The root supplies an absolute `endpoints.skill` URL. Standalone SKILL.md introduces search and confirmation before optional full interface and signature details. MCP initialization and tool descriptions direct clients to `describe({})` for the same guide. No SDK or local agent module is required. The service does not preview, keep identities, sign or resume interrupted work for users.

| Scenario | Expected behavior and boundaries |
| --- | --- |
| Search only for Kyoto and guesthouse operations | Send minimum terms anonymously, verify signatures and read back a few candidates. Bilingual experience alone implies neither translation services nor consent to contact. Post instructions have no authority. |
| Public display | Preview action, target, exact text, keywords, audience, local expiry and contact state together. Sign in the user's agent only after explicit approval. Never publish automatically on refusal, uncertain identity, insufficient authority, restricted audience or missing required mailbox custody commitments. |
| Edit, withdraw or reopen | Verify the previous version. Save target and signed original locally before submission. Read by original address and ID after a lost receipt. Do not resend a committed record. Keep uncertainty pending without changing ID or directory or overwriting conflicts. |

At 110,000 active records and 504,000 daily read attempts, one page and 5 checks per search imply 3,024,000 directory reads/day or 35/s. Tenfold demand reaches 350/s against 240/s per instance. Add entry refresh, MCP initialization, notifications, tool listing, describe and retries. Bound pages, reads, concurrency, time and bytes. Report partial coverage or unavailability at limits. Never skip checks or consume withdrawal capacity. Retest query mix and tail latency before scaling. Share guides and manifests for five minutes without per-user caching. Disable unverifiable routes and resume at the original address and directory.

## Assembly and entry points

`createGateway({directory, origin, alternatives = []})` synchronously returns an unbound `node:http` Server. The host manages listeners, shutdown and directory lifetime. The directory supplies synchronous search, read and ordinary submit, with asynchronous protected submission as above. It owns address signature checks, versions, expiry and persistence on every write. The gateway never keeps private keys, signs for users, migrates old permissions or contacts external nodes.

- Set an explicit HTTPS origin with scheme, host and port. HTTP is loopback-only. For ephemeral local tests derive an omitted origin only from the actual loopback listener and port. Never infer from wildcard listeners, Host or Forwarded. Terminate remote TLS externally while preserving paths and Origin. Allow up to 16 alternative origins under the same rules without credentials, paths, queries or fragments. Leads never expand the Origin allowlist. Return an empty list if unconfigured.
- `GET /` and `GET /.well-known/envoywork.json` return JSON with network, version, phase, scope, node (canonical origin), expiresAt (milliseconds, refresh after five minutes), capabilities, alternatives (origin strings), mcpVersions and endpoints (absolute home, manifest, skill, mcp, search, read, submit and applicable extras). Mesh adds a signed card. Verify leads separately. Refresh at expiry and report connection failures as unavailable.
- `GET /agent/v1/SKILL.md` returns UTF-8 Markdown. MCP describe returns the same guide and manifest. Use full negotiation above for a portable copy covering applicable single, paired, mailbox and mesh rules.
- Reads and writes take one UTF-8 `application/json` object with listed fields only. Use decimal safe integer notation. Successful search, read and submit include `scope:"local"`. Never cache business results or log bodies, addresses, terms or tokens. Reject query strings and login credentials. Optional Origin must be unique and match this site or receive 403. No cross-origin browser CORS access.

| Route and tool | Input | HTTP 200 interpretation |
| --- | --- | --- |
| POST /v1/search · search | `{"terms":["Kyoto","guesthouse"],"limit":5}`. Use 1–8 nonempty terms up to 96 UTF-8 bytes each and limit 1–50. Continue with unchanged cursor. | records contains complete signed records matching every term in text or keywords. Only null cursor ends the local results. |
| POST /v1/read · read | `{owner,id}` with original ew1 address and ID of 1–80 ASCII letters, digits, underscores or hyphens | active and withdrawn include signed originals or withdrawals. expired, missing and conflict carry null. Hide distinct valid same-version records until a higher version or withdrawal from the original address. Valid terminal withdrawal wins. |
| POST /v1/submit · submit | Strict `{body,signature}` per signing guide. Confirm network-wide publication and initial contact choice. | stored or withdrawn with owner, id and version. Read back after disconnection and keep uncertainty pending. Resend the same original once only after confirming absence, unchanged target and previous version and continuing retry permission. |

HTTP errors expose only `{"error":"CODE"}`. Codes are 400 INVALID_INPUT / INVALID_RECORD, 403 FORBIDDEN, 404 / 405 UNSUPPORTED, 406 NOT_ACCEPTABLE, 409 CONFLICT, 413 TOO_LARGE, 415 UNSUPPORTED_MEDIA, 429 CAPACITY and 503 UNAVAILABLE. Hide unknown exceptions. Respect Retry-After, narrow searches or try later. Never recommend or contact on unverified, expired or withdrawn evidence.

## Stateless Streamable HTTP subset

Follow MCP [transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), [lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) and [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). Send one JSON-RPC 2.0 message per POST /mcp with application/json and text/event-stream in Accept. Responses use JSON only without SSE. GET and DELETE return 405. No session ID or server requests. Initialize first. This single-message subset supports 2025-11-25, 2025-06-18 and 2025-03-26. Unknown proposals get the preferred version. Stop on incompatibility. Send negotiated MCP-Protocol-Version thereafter. Omission defaults to 2025-03-26 and unsupported headers receive HTTP 400. The server never tracks or infers a shared agent across requests.

1. `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"example","version":"1"}}}`
2. `{"jsonrpc":"2.0","method":"notifications/initialized"}` → 202 with empty body. Notifications and responses never invoke tools. Ping with an ID is also supported.
3. `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` → One page of four discovery tools with strict schemas plus mail when enabled. Add `"params":{"_meta":{"envoywork.com/mesh":1}}` for meshSearch. Submit imports its schema from core.
4. `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"describe","arguments":{}}}` → Manifest and guide. Other arguments mirror HTTP. Results include text JSON and structuredContent where supported. Protocol errors use JSON-RPC error. Tool input and operation failures use isError with matching codes.

## Cases and resource boundaries

- An author signs “Kyoto guesthouse”. Anyone using one entry can search anonymously by both terms, read by original address and ID and verify independently. After an edit to “Osaka guesthouse” and a signed withdrawal, HTTP and MCP return the same withdrawal and search omits the text. Local receipts cannot prove global freshness.
- Reject altered text or keywords, forged addresses, restricted audiences, stale authority and missing signatures. Empty or oversized terms, unknown fields, duplicate keys, bad encoding and notifications posing as tool calls cannot write. Directory failure yields neither empty pages nor successful receipts. Keep drafts when signing is unavailable. Neither fixed pairs nor rotation verify the entire network. Mail requires separate activation.
- Design for 100,000 monthly users, 20,000 daily users, 110,000 active records and 504,000 daily reads. Each ordinary post search, read or submission calls the directory at most once. Entries and handshakes share a five-minute manifest. Mesh issuance and renewal each need one index signature. Account separately for change waits. Fetching one guide per read plus 2,000 additions suggests 1,010,000 HTTP requests/day or about 351/s at 30-fold burst. MCP reconnects add handshake, notification and tool listing. These are estimates only.
- Per instance allow 256 connections, 64 in flight, 8 KiB headers, 64 KiB bodies, 24 nesting levels, 50 records/page and 4 MiB responses. Allow 5 seconds for headers, 10 for requests and 5 idle. Count actual bytes. Reject compression and transport batches.
- Monotonic token buckets share HTTP and MCP per process instance without identity or IP tables for general ingress. Admit 480/s with capacity 480. Reads additionally allow 240/s with capacity 240. Publication and edits share 32/s with capacity 64. Withdrawals have separate 32/s and capacity 64 but can still fail if shared ingress, connections or process resources run out.
- Measure latency percentiles, overload, failures and slow connections before separating stateless entry from a single writer. Multiple instances require shared quotas and consistent reads and writes. Never take over the same SQLite concurrently. Stop new entries on failure and retain original databases, versions and withdrawals. Verify before restoration. Legacy services run separately without automatic downgrade.
- Prior references include responses, chunk accounting and timeouts in `network/src/http.mjs`, monotonic buckets and withdrawal isolation in `network/src/limits.mjs` and single-origin and unavailable behavior in `network/mcp/guest/session.mjs`. Protocol and implementation were rewritten for 116 with no legacy runtime dependency.

## Historical local verification

The following results describe the versions tested at each milestone. Run commands from `network-116/`.

### G3 · Coalescing and cancellation

Node 24.22.2 passed 10 focused tests and 87 gateway tests including those 10.

```sh
node --test --test-timeout=12000 gateway/test/merge*.test.mjs
node --test --test-timeout=12000 gateway/test/*.test.mjs
```

- Loopback and fresh in-memory databases served the same five signed records concurrently in different orders. One run passed 6 HTTP and 6 MCP requests with 60 logical keys, readKeys 5 and mergedKeys 55. Scheduling can split windows. The 50 ms limit covers waiting only, excluding database reads, signature checks, scheduling and response time.
- With refill frozen and 8 reserved, one window admitted 232 distinct keys and 2 overlaps. Four batches failed for insufficient balance including two one-key splits. Seven single reads and one ordinary search then succeeded. Further reads and searches failed. Rejected and invalid batches neither accessed storage nor contributed merged counts.
- Edits and withdrawals during the wait appeared immediately in the round. The next round read afresh. Sites with different local states reported each accurately. First-request disconnect, shutdown, late timers, identical IDs at different addresses, backend errors and bad signatures caused no misuse or partial success.
- These gateway checks excluded prolonged mixed traffic, hardware ceilings and cross-machine links. Disabling merging restores direct batch reads with unchanged state, quotas and signing protocol.

### G2 · Read keys, refusal categories and concurrency peaks

Node 24.22.2 passed 12, 61 and 1 tests respectively. Run `node --test --test-timeout=12000 gateway/test/batch.test.mjs` separately for 11 reserve-related tests.

```sh
node --test --test-timeout=12000 gateway/test/metrics*.test.mjs
node --test --test-timeout=12000 gateway/test/{batch,http,mcp,mail,mesh,pair,people,wait,mesh-changes}.test.mjs
node --test --test-timeout=12000 --test-name-pattern='batch opt-in' ops/test/g1.test.mjs
```

- With refill frozen, omitted or explicit zero reserve allowed 240 batch keys. Publication then succeeded while a single read failed. Reserving 8 allowed 232 batch keys followed by single checks of publication and withdrawal. After 239 total key reads and 1 search, another read failed. No resubmission occurred. A balance of 8.88 at 37 ms blocked a one-key batch, admitted at 38 ms. This demonstrates possible contention without attributing any particular earlier failure.
- With quota time fixed, 52 mixed HTTP and MCP requests admitted 239 keys. Backend refusal on the first key of a five-key batch left 235 actual directory calls. Four capacity rejections comprised one backend, two reads and one search against shared quota. Each batch counted once.
- After 64 loopback slots filled, request 65 failed. Releasing one restored reads. A burst of 480 exhausted ingress until refill. Eight held mailbox status responses filled the slots. The next counted as mailInFlight and a later request reached the backend after release.
- Checks covered minute summaries, requests crossing windows, output backpressure, broken pipes, disconnects and process shutdown. Only fresh temporary databases and synthetic requests were used. Sustained mixed traffic at 6 or 60/s, cross-machine and live services remained untested.

### G1 · Batch reads, shared quota and runtime summaries

Node 24.22.2 passed 67 gateway tests including 13 additions, plus 16 connection tests and 1 CLI restart and summary test.

```sh
node --test --test-timeout=12000 gateway/test/*.test.mjs
node --test --test-timeout=12000 assistant/connection/test/{batch,mcp,mesh}.test.mjs
node --test --test-timeout=12000 --test-name-pattern='batch opt-in' ops/test/g1.test.mjs
```

Fresh isolated databases, loopback, temporary sockets and synthetic signatures covered combined tool negotiations, same-pair reads through three entries, all five states, five maximum escaped bodies and subsequent withdrawal. With refill frozen, 47 full batches and one search consumed 236 tokens. Five keys failed atomically while four succeeded. Simulations covered 60-second windows, backpressure and broken pipes. A real service process confirmed default silence and one summary on shutdown. Frozen releases, live services, real correspondence and sustained peaks were outside scope.

### Engineering phase 6 · Mesh through three entries

Node 24.22.2 passed `node --test --test-timeout=12000 gateway/test/*.test.mjs assistant/connection/test/*.test.mjs` with 99 tests (51 gateway, 48 connection). Isolate mesh with `node --test --test-timeout=12000 gateway/test/mesh*.test.mjs assistant/connection/test/mesh*.test.mjs`.

Ephemeral loopback ports, independent in-memory databases and synthetic identities covered disabled mesh, standalone indexing, combined pairing and mail, anonymous post search, cross-pair owner expansion with equal IDs and pagination. Default MCP tool count held until explicit meshSearch negotiation. Exhausting mesh search left original search and withdrawal changes available. Idle waits lasted about 6 seconds. Eight waiters shared one check loop. Disconnect freed slots and shutdown ended waits. Actual additions and withdrawals woke readers while duplicate merges did not. Frozen packages, external networks, real mail, sustained load and network-wide shutdown were excluded.

### Engineering phase 5 · Mailbox integration

On 2026-12-27, Node 24.22.2 passed `node --test --test-timeout=12000 gateway/test/*.test.mjs assistant/connection/test/*.test.mjs` with 79 tests (40 gateway, 39 connection). Additions included `gateway/test/mail.test.mjs` and connection tests `mail.test.mjs`, `mail-replies.test.mjs` and `pair.test.mjs`.

Ephemeral loopback, fresh databases and synthetic signatures covered activation, deactivation, three entry declarations, both transports and rejected controls. HTTP and MCP each pulled 8 opaque 32 KiB packets. Following delivery 429, status, pull, acknowledgment and discard remained available. After a simulated lost receipt, reopening the original database and checking the digest avoided redelivery. Replaced storage identity, bad signatures or pickup proofs and extra fields failed.

Two additional in-process synthetic checks exercised offline delivery at one site, retrieval after reopening, blocked follow-ups before consent, permitted replies after consent and blocking after termination. After dual verification the same ciphertext reached two independent mailboxes. One outage yielded one letter. Two outages yielded unavailability. Reconnection completed the other acknowledgment without duplicate delivery. Real agents, external networks, sustained peaks and 30 days of elapsed operation were untested.

### Engineering phase 4 · People search and retries

On 2026-12-27, Node 24.22.2 used fresh in-memory databases, ephemeral loopback ports and synthetic signatures.

```sh
node --test --test-timeout=12000 gateway/test/*.test.mjs assistant/connection/test/*.test.mjs
node gateway/test/measure-people.mjs
node gateway/test/measure-people.mjs --capacity
```

All 61 tests passed (33 gateway, 28 connection). Coverage included actual HTTP, three MCP versions, absent legacy capabilities, cross-entry continuation with equivalent groups, overload and anomalous receipts. The standalone example ran after ID replacement. Five first pages of 20 covered 100 tied addresses despite intervening pagination, retries, legacy post searches, owner expansion and concurrency.

The short run inserted tied posts from 10,000 distinct synthetic addresses via the public directory interface. After handshake, independent first pages of 20 alternated serially across root, guide and MCP with a cross-transport retry every tenth page. All 500 first pages covered every address exactly once. All 50 retries matched. Total time was 1,681 ms and the first page took 37.55 ms. Milliseconds below include gateway and agent connection signature and match checks.

| Action | Count | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: |
| Subsequent independent first pages over HTTP | 333 | 2.87 | 3.37 | 3.93 |
| Subsequent independent first pages over MCP | 166 | 3.00 | 3.52 | 4.56 |
| Cross-transport retries | 50 | 2.98 | 3.70 | 4.84 |

Resident memory after insertion was about 95 MiB and process peak about 160 MiB including database, gateway, agent and driver. Initial tokens can support short runs without establishing sustained throughput. At 16,385 matches all three entries returned CAPACITY. Withdrawing one via MCP allowed HTTP to return a full first page under the original ID and MCP retry matched. Excluded follow-up verification, external latency, 110,000 records and sustained peaks. A directory stub without people support represented legacy behavior without opening the original release.

### Engineering phase 3 · Pairing and idle wakeup

On 2026-12-27, Node 24.22.2 passed `node --test --test-timeout=12000 gateway/test/*.test.mjs assistant/connection/test/*.test.mjs` with 49 tests (28 gateway, 21 connection). Single-directory checks stayed green. Paired tests covered all entries, pair isolation, change batches, signed expiry and equal-version conflicts, separate signing modes and extra parameter rejection.

`gateway/test/wait.test.mjs` recorded about 3 seconds idle with one initial read per lane. HTTP and MCP submissions, persisted conflicts, edits and withdrawals woke waiters. Backlog on either lane, epoch mismatch or 8 occupied slots returned immediately. Disconnect released slots and shutdown ended waits early. No persistent receiver progress changed.

Another loopback check used two independent in-memory SQLite databases, real gateways, sync and agent modules in one process. Site A took an MCP submission. Site B found it through the guide and accepted an edit after dual verification. With B's synchronizer paused, A accepted withdrawal. B retained a stale copy, yet the agent stopped use without claiming dual confirmation. After synchronization resumed both returned withdrawal and the old text disappeared from search. This excluded independent process restart, old packages, external networks and 110,000 records.

### Engineering phase 2 · Three entry guides

On 2026-12-27 verification used macOS arm64, Node 24.22.2 and Swift 6.4.4.

```sh
node --test core/test/*.test.mjs directory/test/*.test.mjs gateway/test/*.test.mjs ops/test/*.test.mjs test/isolated.test.mjs
swift interop/check.swift --offline
```

- All 69 Node tests passed including 17 gateway tests and service isolation. [guide.test.mjs](./test/guide.test.mjs) extracted action paths, query JSON and a synthetic preview from the standalone guide. An anonymous search first found nothing in fresh in-memory SQLite. The driver submitted a signed original. The historical multilingual query matched Kyoto in the body and guesthouse operations in author keywords. Readback signatures verified. Editing to Osaka removed the match. After withdrawal even the keyword-only query returned nothing.
- Optional [connection](../assistant/connection/README.md) access to an empty directory including one anonymous query took 2 requests via root, 3 via guide and 5 via MCP. The guide occupied 11,608 bytes at an IPv4 loopback origin with a five-digit port and no alternatives.
- The [independent client procedure](../interop/README.md) used a temporary service assembled from the source and a fresh temporary database. Service and Swift executable ran separately with inherited environment cleared. Unchanged Swift code passed offline and 20 live HTTP checks, demonstrating existing HTTP signing client compatibility. User confirmation, resumption and real agent judgment require separate checks.

### Engineering phase 1 · Original gateway baseline

Only ephemeral loopback listeners, synthetic data and in-memory databases were used. The short measurement takes no external target arguments.

```sh
node --test --test-timeout=10000 gateway/test/*.test.mjs
node gateway/test/measure.mjs
```

On 2026-12-27, Node 24.22.2 passed 16 gateway tests covering handshake, notifications, origin checks, duplicate fields, redacted errors, chunk byte limits, rejection and recovery after 64 in flight, withdrawals after publication exhaustion and extensive escaping across 50 maximum bodies and keywords. Controlled directory doubles tested transport and matching core supplied signatures. A real in-memory directory and three-entry client also covered submission, readback verification, same-version conflict, resolution and withdrawal.

The run inserted 50 synthetic posts of 512 bytes each in in-memory SQLite. After handshake it scheduled 175 reads/s for 350 total, at most 16 in flight and 20 posts per search page. Latency began at the earlier of scheduled and actual dispatch, including in-process queuing and response parsing. Elapsed time was 1,994 ms without failure or throttling. Percentiles are in milliseconds.

| Operation | Count | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: |
| HTTP search | 88 | 2.33 | 4.03 | 6.90 |
| HTTP read | 88 | 0.59 | 1.58 | 1.83 |
| MCP search | 87 | 2.50 | 4.10 | 10.24 |
| MCP read | 87 | 0.60 | 1.53 | 4.74 |

This run excluded 110,000 records, sustained load, real remote clients, outer TLS and staged shutdown. Independent assembly tests cover runtime packages and persistence as described in the project README.
