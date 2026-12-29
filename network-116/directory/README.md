# Directory storage and verification · 116

This guide covers local directories, fixed pairs, people search, mesh indexes and portable public posts. Give each store its own SQLite file.

## Portable public posts · v11

Open `openPortableIndex({path, existing, storeGuard, sessionLimit})` from `directory/portable.mjs`. Only `path` is required. Use a new file in a private directory, then `existing:true` when reopening it. The file uses format 11, a persistent node key and change epoch, and a fresh `peopleEpoch` for each open. The signed card must use that epoch, the index key, a null peer and a null mail key. Other formats cannot open this file or be converted in place. The author signs the record independently of the carrier. Never supply a pair, a contact route or a witness.

- `submit(record)` verifies the portable signature and returns `{status,owner,id,version}` after commit. The only statuses are `stored` and `withdrawn`. An index can accept version 7 without earlier versions. Retrying the same current record changes no position. An older publication fails with `CONFLICT` on submission and is ignored in replication. Two different signed texts at version 7 suspend display and circulate as two signed heads. The conflicting submission reports `CONFLICT` after that suspension commits. A higher version can resolve the conflict.
- A signed withdrawal closes the author's ID permanently, even as the first record or against a later publication. Retain the highest signed withdrawal. A different owner can use the same ID independently. An expired publication retains a signed head without text. Only a new higher version can replace it. Reopening and clock rollback must not restore expired text.
- `read({owner,id})` returns the local status and the signed record for `active` or `withdrawn`, otherwise null for `missing`, `expired` or `conflict`. `search({terms,limit?,cursor?})` uses the bounded text index and returns `{records,cursor}`. People queries and legacy signatures are rejected. A local observation may lag other indexes and grants no contact permission.
- Use `changes({lane,after,limit})`, `merge(item)`, `mergeBatch(node,items,lane,checkpoint?)`, `progress(node,lane)` and `checkpoint(node,{lane,epoch,after})` with portable evidence only. Each lane sends up to 32 changes per page. Merge up to four per transaction. A bad signature cannot advance the checkpoint. Replay from durable progress after failure. Stop the receiver before `close()` and preserve the original file and withdrawals when disabling this capability.

At 110,000 active posts and 2,000 daily additions, budget each copy independently. Check `usage()` and replication lag. Each file retains the catalog limits of 150,000 active posts, 256 active per owner, 1,000,000 retained IDs and 8 GiB. Reserve 8,192 additional IDs for previously unseen withdrawals and 64 MiB of pages for cleanup and terminal changes. Under pressure, stop taking new posts before compromising withdrawal handling. These are admission limits, not throughput measurements.

From `network-116/`, run `node --test directory/test/portable*.test.mjs`. The 16 local checks on Node 24.22.2 used synthetic signatures and fresh stores. A blocked SQLite commit left the old record visible until a successful retry. A failed four-item merge preserved its valid prefix and left the source cursor unchanged. Tests filled one owner's 256 active slots and checked the retained-ID reserve at its exact admission boundaries without filling a million rows or exhausting a disk.

## G4 · Persistent witness binding

See the [operator guide](../README.md) for preparation and failure recovery. To protect a paired directory, call `openDirectory({path,pair,witness:{node,stamp}})` explicitly. Only the CLI knows both origin URLs A and B. Direct callers must first verify that A, B and witness W are all distinct. The directory rejects noncanonical origins, invalid instance stamps, extra fields and accessors. It returns a detached, frozen `directory.witness` copy. Single directories and mesh indexes reject this option.

When creating a protected database or upgrading an existing pair from SQLite `user_version=3` to 7, the directory checks the full schema, original pair, counts and change sequence constraints before creating a dedicated single-row binding table and version marker in one transaction. It preserves the pair, signed records, replication epoch, checkpoints and public protocol version. Older programs reject the new schema and version. Connections opened before the upgrade reject writes when the schema generation changes. Subsequent transactions recheck the marker and binding. After failure, verify the same original database before retrying. Never remove the binding or downgrade temporarily.

Only protected `submit` and `merge` calls are asynchronous. Before the first wait, the directory copies the signed original or evidence, verifies signatures and checks versions and quotas. Expired signed posts follow normal cleanup rules. Once W acknowledges all required signed heads, a fresh write transaction rechecks version, limits, terminal state and database identity. A late edit cannot overwrite a withdrawal committed during the wait. A same-version conflict requires W to acknowledge both heads, including any pre-upgrade original. Incomplete acknowledgment, closure or commit failure precludes success.

### G5 · Write deadlines and acknowledgment

Under the [shared witness protocol](../core/witness.md), the origin sends each signed head once to W at `/v7/observe`, allowing up to 2,200 ms per head. Ordinary changes send one head. Two distinct heads in a same-version conflict go sequentially, with a combined limit of 4,400 ms. Transport rejects requests above 64 in flight. Both writes and replication wait for observation receipts.

The reference agent allows 5,000 ms for the whole submission, including observation. If both heads use their full budgets, only 600 ms remain for the agent–origin round trip, validation and commit. An agent timeout cannot cancel work already underway at the origin. Without all receipts, the origin leaves the change uncommitted. W may already have recorded the edit or withdrawal and suspended the old version. If the agent receives no result, keep the original signed record marked unconfirmed. Check the origin first. Never assume loss or resend automatically. Refresh existing posts separately while both origins are online.

From the source root, run `node --test directory/test/witness*.test.mjs ops/test/g4.test.mjs`. These tests use new temporary files or in-memory databases, synthetic signatures and loopback services. They cover upgrade and commit rollback, missing parameters, incorrect bindings, stale connections, mutations during waits, incomplete conflict heads, concurrent withdrawals and closure during acknowledgment.

## G3 · Session capacity and storage protection

`openDirectory` and `openMeshIndex` accept two optional settings. Both validate configuration before opening a file and preserve the existing schema and reopening requirements. See the [operator guide](../README.md) for flags, aggregate metrics and traffic distribution.

- `sessionLimit` accepts only the numbers 4096 or 8192 and defaults to 4096. Each open instance independently caps people search sessions and shared criteria pools. Existing [page and reference budgets](./rotation.md) still apply. Each session or pool occupies one expiry queue position.
- `storeGuard` accepts only booleans and defaults to `false`. When enabled, a write transaction verifies signatures and applies expiry and version rules before checking new local IDs against active records, retained IDs and pages in use. Pressure reaches warning at 70% and blocks new local IDs at 85%. Edits to existing IDs, withdrawals and remote merges retain normal checks, hard limits and withdrawal reserves. Mesh indexes merge changes from neighbors or the local origin pair and accept no direct submissions. Routing new posts to another pair cannot by itself contain long-term replica growth because merges remain capped.
- With protection enabled, a background check runs every second. Each transaction processes up to 8 entries. After a full batch it retries in 50 ms. A lock or other error rolls back the batch and defers retry until the next second. Keep expiry and conflict evidence and signed withdrawals. Old IDs remain reserved. Foreground reads hide expired content immediately. Closing cancels the timer.
- Synchronous `usage()` reads counts, page totals, pressure, background failure counts and in-memory people search counts in a separate read transaction. Active totals include expired entries awaiting physical cleanup. Local callers can inspect pressure with protection off, when it has no effect on admission. An inaccessible database raises `UNAVAILABLE`.

Run `node --test directory/test/*g3.test.mjs` from the source root. For a separate file-backed check, run `node directory/measure-guard.mjs`. It signs and submits up to 250 short posts per address individually to a new paired directory and cleans up afterward. One local Node 24.22.2 run warned at 105,000 and paused new IDs at 127,500, including after reopening the same database. Edits, withdrawals and remote changes still succeeded. New IDs worked again below the active threshold. Reopening with protection off preserved evidence of additions and withdrawals. The run took 103.112 seconds. The main file held 105,992,192 bytes at the pause and peak process RSS reached 117,104 KiB. The run excluded networking and large posts and cannot predict production throughput. Retained ID and used-page percentages were checked at boundary values without filling a million IDs or an 8 GiB file.

## Phase 1 · Single directory

Section 7 of 116 defines public, display-only records for one local SQLite directory. This interface reads no other sources and performs no forwarding, contact, transactions, device registration, cross-node verification or final relevance rotation. Users need no runtime installation.

### Synchronous API

Import `openDirectory({path})` from `directory/index.mjs`. Use Node 24 built-ins and a new file in a dedicated directory or the same file created by this version. Tests can use an isolated `:memory:` database. Serve each database from one process. Never replace, copy or move live files. Single-directory mode offers no automatic migration or fallback to an older database.

- `submit({body,signature})` independently verifies signatures and all fields through `verifyPost` in `core/index.mjs`. IDs contain 1–80 ASCII letters, digits, underscores or hyphens. Text allows 4096 bytes. Authors may supply up to 16 keywords of up to 96 bytes each. Success returns `{status:"stored"|"withdrawn",owner,id,version}`. A `stored` receipt confirms local acceptance of that version only. Read again to check visibility. A valid but already expired version retains version and digest without displaying text.
- `read({owner,id})` allows anonymous access by key. `active` returns the full signed original and `withdrawn` the full signed withdrawal. For `missing`, `expired` and `conflict`, expect `{status,record:null}`. The directory checks the signature and storage key before returning a record. A read represents this directory's state at that instant.
- Anonymous `search({terms,limit?,cursor?})` takes 1–8 well-formed nonempty strings without NUL, each up to 96 UTF-8 bytes. Trim surrounding whitespace from terms. Normalize text, individual keywords and terms separately using NFC, lowercase, then NFC. Each term must match a literal substring within one field. Different terms can match different fields. There are no wildcards, inferred segmentation, seniority weights or history weights. The result is `{records,cursor}` with complete current signed originals. Integer `limit` ranges from 1 to 50 and defaults to 20.
- Each new post receives a random internal order key. Pages advance by that key with a revision ceiling fixed on the first page. Every page rechecks invalidation, edits and withdrawals. New posts and revisions wait for a new search. A cursor binds to the open instance and normalized terms for 15 minutes from the first page. Start fresh after restart. A nonempty cursor allows continuation even when candidate verification exhausts its budget on an empty page. Only `cursor:null` indicates that the search has reached the end. Post search keeps no session table, query log or shared rotation state.
- `close()` is idempotent. Errors carry generic codes only. `INVALID_INPUT` indicates bad arguments or cursor, `INVALID_RECORD` an invalid signature or field, `CONFLICT` a version conflict and `CAPACITY` a resource limit. `UNAVAILABLE` signals an uncertain result, including closure, lock timeout, storage failure, incompatibility or corruption. Never interpret failure as success or no matches.

### Interoperability examples

| Input or state | Observable result |
| --- | --- |
| B signs version 1 with text “Kyoto guesthouse” and keyword “homestay management” | A can find it with “Kyoto” and “homestay”, read anonymously and verify the signature. “househome” cannot span the fields. |
| Retry identical signed content with reordered object keys | The same version is idempotent. Different addresses may independently use the same ID. |
| Unsigned or altered content, forged withdrawal, legacy permissions, nonpublic content or a contact request under the original display-only contract | `INVALID_RECORD` leaves the original intact and causes no conflict. The current schema also supports validated contact routes under the later mail protocol. |
| Start an unknown ID at version 2, withdraw an unknown post locally, replay an older version or skip a version | `CONFLICT` preserves the accepted version. |
| Two valid but different version 1 posts share an address and ID | The second submission reports `CONFLICT` after durably suspending display. Restarting or retrying either text still yields `conflict`. Consecutive version 2 can resolve it. |
| B edits to “Osaka guesthouse” at version 2 and signs a version 3 withdrawal | Kyoto disappears from search, then Osaka. The signed withdrawal survives restart. Retrying it succeeds. No text can revive the post. A valid withdrawal also wins against text at the same version. |
| The signed deadline is reached, to the millisecond | Search skips the post. Reads return `expired` without text. The highest version remains, allowing a consecutive update or withdrawal. Indefinitely valid profiles need no renewal. |
| New entry quota exhausted, database locked or path points to unrelated SQLite or legacy data | Withdrawals remain possible at quota. Failed writes receive no success receipt. Originals and indexes commit or roll back together. Foreign databases fail to open. |

### Load and recovery

Design inputs are 100,000 monthly and 20,000 daily active users, 110,000 active records, 770,000 cumulative IDs in year one, 504,000 daily read attempts and 2,000 daily additions. One directory averages about 5.83 reads/s, rising to 58.3 at 10× load and 175 at 30×. At 2 KiB per post, 110,000 texts alone need about 215 MiB. Budget separately for signatures, indexes, keywords, retained versions and rollback journals. Measure actual throughput separately from these engineering limits.

- One connection runs synchronously with one transaction per basic action and no remote checks. Writes first acquire the SQLite write lock with a 100 ms wait limit. Version, original, counts and index commit together. If a receipt is lost, verify state before retrying the original signature. Callers bound request bytes, concurrency and queues.
- Limits are 150,000 active records, 1,000,000 retained IDs and 256 active posts per address. Each operation cleans up to 8 expired records. During backlogs, one slot is reserved for the submitter's expired records so other owners cannot repeatedly block valid posts. Searches filter by time immediately. Persist the observed time as a lower bound when expiry occurs to prevent clock rollback from reviving expired content. Withdrawals and conflicts bypass new-entry quotas. The main file is capped at 8 GiB. Ordinary publishing leaves at least 64 MiB of spare pages. Disk or journal exhaustion can still occur. Report any failed write.
- Index only valid public content. Each term contributes up to 5 required fragments, at most 40 FTS5 fragments in all. Visit candidates by index row ID, recheck up to 512 and inspect one extra for continuation. Finally verify the entire term per field. Popular short terms, long text, sparse intersections and index merges can occupy the synchronous thread. Active volume and file limits bound internal FTS posting lists. The candidate cap gives no worst-case latency guarantee. Withdrawals and expiry end display without guaranteeing physical erasure from file fragments, backups or readers' copies.
- The projected 110,000 and 770,000 already consume 73.3% and 77% of the respective record limits. Before deployment measure throughput, tail latency, failures, backlog, spare pages and restart recovery on target hardware. Near capacity, throttle additions first and preserve withdrawals. Evaluate a separate writer process or sharding by original address using measurements. When state is uncertain, disable the new entry point, isolate the database and journals, then verify latest versions, conflicts and withdrawals before restoring service. Never serve a stale snapshot or switch directly to an old database.

### Implementation lineage

Historical references include text normalization, padded trigrams, required fragments and stateless cursors from `network/src/catalog-query.mjs`, lock-first decisions, clock floors and batched cleanup from `store.mjs`, strict tables, expiry indexes and file checks from `store-schema.mjs`, and active and cumulative quotas and withdrawal reserves from `catalog-capacity.mjs`. Version decisions, randomized initial order, signed originals, conflict state, cross-field searches and the independent schema were rewritten for 116.

### B verification · 2026-12-27

Run from `network-116/` using Node v24.22.2 with built-in SQLite 3.53.4. These checks use temporary local data and disposable signatures. Runtime dependencies include directory modules `index.mjs`, `search.mjs`, `storage.mjs`, `replication.mjs`, `people.mjs`, `rotation.mjs`, `core/index.mjs`, `core/people.mjs` and their dependencies. The runtime package excludes tests and measurement scripts.

```sh
node --test directory/test/*.test.mjs
node directory/measure.mjs 110000
node directory/measure.mjs 110000 --disk
```

B01–B03 passed 22 tests. [Files and locks](./test/files.test.mjs) cover wrong databases, file replacement, two connections, lock timeout and corrupt signatures. [Versions and capacity](./test/versions.test.mjs) cover initial publication, edits, withdrawals, same-version races, restart, clock rollback, quotas, simultaneous expiry and failed commit rollback. [Search](./test/search.test.mjs) covers anonymous, cross-field and multilingual queries, byte limits, NUL, page retries, skipping edited, withdrawn or expired entries and candidate budgets.

B04 used FTS5 MATCH with a row ID lower bound and primary-key lookups without temporary sorting. Expiry batches used the `by_deadline` covering index. Each file open checks format, schema, counters and internal FTS integrity. Startup cost grows with stored volume. Markers and counts cannot establish snapshot freshness.

B05 ran two independent serial samples through the public API. Each signed 110,000 posts from 5,500 synthetic addresses with 20 posts per address, 2048 bytes of text and two keywords per post. Each read scenario ran 100 times. Values are P95 / P99 in milliseconds. Submission includes directory verification. Total loading includes private key generation and signing. Each run also withdrew one post. The file database was closed and reopened to verify its signed withdrawal.

| Action | In memory | Temporary file |
| --- | ---: | ---: |
| Submit | 1.045 / 1.636 | 1.434 / 2.526 |
| Read one | 0.242 / 0.310 | 0.126 / 0.288 |
| Popular single character, first 20 | 2.694 / 3.791 | 1.776 / 1.893 |
| Next 20 | 2.763 / 4.289 | 1.732 / 1.968 |
| One term in text and one in keywords | 2.877 / 3.473 | 1.881 / 2.343 |
| No match | 0.139 / 0.241 | 0.103 / 0.208 |

In-memory loading took 57.932 seconds with sampled RSS of 753 MiB. Temporary file loading took 106.650 seconds with RSS of 130 MiB, a 523,546,624-byte main file and one reopen in 232.146 ms. Retry verification and mass expiry cleanup improved between measurements. Neither sample included retries or expiry. B01–B03 checked those branches separately.

These local serial samples used repeated text, identical popular terms and warm caches. They excluded real text distributions, sustained concurrency, network costs, a full year's retained IDs, full-disk failure, disaster recovery and production capacity. They cannot predict network-wide or multi-machine performance.

## Phase 3 · Local storage for a fixed pair

Under 116 §9, `openDirectory({path,pair})` binds an isolated new database to a canonical base64url encoding of a 32-byte pair ID and a random database epoch. Use the core `pairId` function with both canonical origins. Omitting `pair` preserves the original single-directory schema and permissions. Single directories, paired directories and other pairs cannot open one another's databases. Existing files receive no automatic initialization or migration between modes. Searches and reads still describe only the local site.

- A local author's `submit(record)` must sign the site's pair. Start at version 1 and increment consecutively. Section 7 retry, conflict and same-version withdrawal precedence rules apply. Single directories reject records with `pair` and expose no replication methods.
- `changes({lane,after,limit})` returns `{epoch,lane,next,more,items}`. The random `epoch` stays fixed for this database. The `withdraw` lane lists signed withdrawals only. The `state` lane lists active originals, expiry or conflict evidence. Each uses an independent sequence and requests 1–32 entries strictly after `after`. Only the current state of each post is indexed. Gaps are valid. Empty results preserve `next=after` even when a replacement database has a shorter sequence. Otherwise `next` is the final item's sequence. Continue while `more` is true.
- `merge(item)` verifies the signature and pair independently before considering version, even for older input. It accepts only `{record}`, `{expired:head}` or `{conflict:[head,head]}`. Expired originals retain only state evidence. Expiry evidence must have reached its signed deadline. Conflict requires two signed publications with identical pair, address, ID and version but different digests. Valid duplicates and changes suppressed by a terminal state create no new sequence. Merges can skip intermediate versions. Invalid records raise `INVALID_RECORD` and resource failures raise `CAPACITY` or `UNAVAILABLE`.
- `progress(lane)` reads the peer's `{epoch,after}`, initially `{epoch:null,after:0}`. The synchronizer records `checkpoint({lane,epoch,after})` only when the entire page has merged. The native unguarded receiver can include that checkpoint in its last write transaction. Reset to 0 first on epoch change. Replay safely if power loss or lock failure leaves progress behind. One successful item cannot establish batch completion.
- Each transaction updates the current original or state evidence, search index, quota and local sequence together. Withdrawal retains only the author's signed withdrawal. Conflict retains two signed heads and expiry one. Removing logically visible content cannot guarantee erasure of historical copies.

### Durable replication turns

For a paired directory without a witness, the local receiver can call synchronous `mergeBatch(items, lane, checkpoint?)`. The mesh equivalent is `mergeBatch(node, items, lane, checkpoint?)`. Each turn contains one to four changes from the same source and lane. Only the final turn of a validated page may supply its `{lane, epoch, after}` checkpoint. Send empty-page generation changes and resets through the existing checkpoint method. There is no new wire action. A single directory or a witness-bound pair has no batch writer.

Process changes in order against the latest rows and counts inside one SQLite write transaction. Recheck signatures, routing, versions, expiry and limits for every item, including replays. Keep the rollback journal and synchronous EXTRA. With five changes the first four commit before yielding. The fifth and page checkpoint normally commit together. If item three is invalid, only the first two can commit, the fourth is untouched and the old checkpoint stays in force. Report failure after preserving that prefix. A lock, rollback or commit failure may discard a whole turn. Resume at the previous durable checkpoint and let idempotent merges recognize earlier work. Never advance progress based on the number of items in a prefix because snapshot positions may have gaps.

At the existing 32-item page limit, a successful nonempty page needs at most eight write transactions for merges and progress combined. There is no timer to collect more items and no new queue. A turn still blocks the local writer during validation and disk synchronization. Keep the 100 ms lock wait and existing capacity and withdrawal reserves. The single-item operations, files and checkpoints remain compatible with the prior receiver. Stop receivers before changing builds and retain the authoritative stores.

**Local checks.** From `network-116/` on Node 24.22.2, run `node --test directory/test/replica-*.test.mjs`. In fresh paired and mesh files the SQLite header change counter advanced five times for four individual changes plus a checkpoint, once for the equivalent turn and zero times for its identical replay. This measures committed file changes. It does not measure sync calls, latency or sustained throughput. The receiver tests interrupt a nine-item page after four changes, reject an invalid sixth signature after reopening, then recover with a withdrawal ahead of the corrected page. Other checks cover a blocked commit, a sequence limit reached during indexing, a refused checkpoint and witness binding.

**Examples.** If A advances from version 1 through version 3, B can merge version 3 directly. Direct submission from version 1 to 3 at B fails. Two valid texts at version 3 suspend display at both sites and propagate signed evidence until version 4 resolves the conflict. A valid version 2 withdrawal signed during disconnection still terminates version 4 on reconnection. Among signed withdrawals retain the highest withdrawal version. No text can revive the post. Forged signatures, premature expiry claims, conflicts with only one head and cross-pair inputs fail.

**Load and recovery.** Each site indexes 110,000 posts. At 504,000 searches per day with five records checked at both sites per search, allow 5,544,000 business operations daily plus handshakes, polling, reconnections and catch-up. Each post adds one current position indexed by lane and sequence and at most two signed heads. Read at most 33 candidates to return 32 items. Yield every four items. Guarded receivers still await each item and save progress separately. With §7 size limits, worst-case JSON escaping yields about 1.1 MiB for 32 items. Existing record and page limits remain. Existing IDs can still be withdrawn at ordinary quota. Reserve up to 8,192 retained IDs for previously unseen withdrawals. Reject excess at hard limits and never advance a failed batch's checkpoint. Reduce additions first, keep withdrawals available and evaluate sharding and batch verification from measurements. If state is uncertain, disable the paired entry point until the latest state is verified. Never switch to an old single-directory database.

### Phase 3 measurements · 2026-12-27

Run from `network-116/` with Node v24.22.2.

```sh
node --test directory/test/*.test.mjs
node directory/measure-pair.mjs 11000
```

All 39 tests passed, including 22 single-directory tests. [Pair files](./test/pair-files.test.mjs) and [replication](./test/replication.test.mjs) cover pair isolation, separate progress, database replacement, skipped versions, withdrawal precedence, conflict and expiry evidence, restart and clock rollback, corrupt evidence, quotas, lock failures and whole-batch replay after interruption. Change queries use the lane and position index before reading current entries by row ID.

Two independent temporary databases used 550 synthetic addresses with 20 posts each, 2048 text bytes and two keywords per post. The source loaded 11,000 posts in 9.802 seconds. The replica caught up in 344 batches over 10.586 seconds with P95 of 37.964 ms per batch and 26,759,019 total JSON bytes. After merging one additional signed withdrawal, the replica reopened in 34.406 ms. The withdrawal and both checkpoints verified. Source and replica main files measured 53,997,568 and 54,030,336 bytes respectively. Sampled process RSS was 148 MiB.

The single process called directory methods serially, including export, JSON measurement, individual merges and batch checkpoints. The run excluded transport, 110,000 posts at each site, sustained concurrency, disk exhaustion and production traffic.

## Phase 4 · People search by address

Under 116 §10, local entry points for both single and paired directories use the same `search` method. The original `{terms,...}` post search stays unchanged. Each opening generates a new `peopleEpoch` for people request IDs only. Supply `{mode:"people",requestId,must,prefer?,owner?,limit?,cursor?}`. After normalization by `core/people.mjs`, the directory returns `{mode:"people",requestId,records,cursor}`. The transport layer adds `scope` separately. Invalid requests raise `INVALID_INPUT`, incomplete group evaluation raises `CAPACITY` and storage or signature recheck failures raise `UNAVAILABLE`. Never fall back to post search automatically.

- Reuse the FTS5 literal fragment index. Accept any expression within each required group and intersect all required groups. This selects candidates only. Check exact matches separately in text and each keyword. Choose the highest-ranked post per address, breaking ties by lowest ID in code-unit order. For a specified `owner`, use the active address index and return all matching posts for ordering.
- In one SQLite read view, call `page({query,now,collect,resolve})`. The `collect` callback supplies a complete read-only array of `{slot,revision,owner,id,rank}` references. The `resolve` callback uses the primary key to recheck reference, state, expiry, original signature, directory pair, match and score. Skip invalid or revised posts. Never substitute a new version on an old page. See [rotation and retries](./rotation.md).
- When expiry is observed, first commit cleanup of up to 8 entries and the clock floor separately. Allocate rotation positions in the subsequent read transaction. Failed cleanup consumes no positions. New submissions, withdrawals, conflicts, replication and edits update the index and directory revision in the same write transaction. Restart discards memory state and rejects continuations with old IDs.

**Examples.** For `must:[["guesthouse","homestay"],["Japanese and Chinese"]]`, an operator writing “Kyoto guesthouse services in Japanese and Chinese” qualifies. A post matching both groups only through author keywords also qualifies in a lower rank. Two posts from one address matching one group each do not qualify. A preferred “check-in guide” appearing only in keywords adds no points. If posts b and a at one address tie, select a. Expanding that address shows both. Once a expires, an old page cannot substitute b or a new version of a for that address. A fresh search selects a representative again. Never return an invalid signature.

**Load and fallback.** Design for 100,000 monthly and 20,000 daily active users and 110,000 active posts. A cold query checks up to 16,384 indexed candidates and 64 MiB of cumulative original JSON. Inspect at most one extra row to detect overflow. Reject the entire query above either limit. Owner expansion retains the 256-active-post cap. Each open instance caches up to 64 criteria sets and 32,768 references in total for at most 120 seconds. Keep only keyed criteria digests, minimal references and invalidation boundaries. Recollect after a directory revision or matching post expiry. Never cache raw queries, bodies, signatures or personal exposure. Reverify every original, up to 20 per page. These limits cannot bound actual time spent traversing FTS posting lists. Checking five records at both sites implies about 5,544,000 daily actions. Under persistent hot-cache invalidation, broad queries or long-tail pressure, limit requests first. Evaluate separate query processes, merging sharded results and batch verification. Never present rotation over a truncated sample as fair coverage.

### Phase 4 measurements · 2026-12-27

Run from `network-116/` with Node v24.22.2. The test command covers storage and search using the actual shared rules and rotation implementation. Rotation's own tests count separately.

```sh
node --test directory/test/{files,versions,search,replication,pair-files,people,people-state}.test.mjs
node directory/measure-people.mjs
node directory/measure-people.mjs --capacity
```

All 53 tests passed, including 39 earlier tests and 14 new [grouping and index](./test/people.test.mjs) and [invalidation](./test/people-state.test.mjs) cases. Coverage includes a Kyoto operator versus keyword advertising, A through G, 100 people in five batches, full pagination for 521 people, representatives and expansion, reordered criteria, unrelated changes, cache reuse and eviction, cross-connection edits and withdrawals, conflict, expiry, lower-version signed withdrawal, corrupt signatures, reopening epochs and cleanup commit failure. The query plan uses FTS5 MATCH then row ID lookups. Expansion uses `by_owner`.

A temporary file loaded 10,000 synthetic addresses generated individually, each signing one post with 2048 text bytes and two keywords, in 12.710 seconds. Exactly 10,000 distinct addresses appeared across 500 independent first pages of 20. Retrying the original ID every tenth page reproduced all 50 pages. Including retries and assertions, the round took 1.222 seconds. The main file measured 47,017,984 bytes. Process RSS before and after search was 102 and 255 MiB respectively, including harness and runtime overhead.

In a separate database, 16,384 posts matching the same term grouped successfully. Post 16,385 caused `CAPACITY` for that query. A specified address still expanded independently. Withdrawing the extra post restored normal search. Another 2,800 posts of 4096 text bytes each exceeded 64 MiB after JSON escaping and also triggered explicit rejection.

The cold query took 114.450 ms. Subsequent synchronous directory calls are in milliseconds below. This local single-process serial sample used repeated synthetic text and stable grouping. It excluded networking, sustained concurrency, mixed hot and cold terms with writes across 110,000 posts, production traffic and multi-machine capacity.

| Action | Count | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: |
| Subsequent independent first pages | 499 | 1.687 | 3.826 | 4.940 |
| Original ID retries | 50 | 1.621 | 3.106 | 4.199 |

## Phase 6 · Independent mesh index

The only new runtime entry point in 116 §12 is synchronous `openMeshIndex({path})` from `directory/mesh.mjs`. Use a separate new file or reopen the same mesh index. Tests may use `:memory:`. Single directories, paired directories, mailboxes and mesh indexes use separate databases and reject one another's files. The mesh index offers no author submission, original-pair readback, mailbox or delegated authority. Preserve the database when disabling mesh participation. The original pair continues independently.

- `key` is the database's dedicated node signing address and survives restart. `signCard(body)` calls the shared card signer without exposing the private key through the interface. Each opening randomizes `peopleEpoch`, invalidating old people request IDs on restart. The replication epoch persists separately.
- `merge(item)` admits only globally public signed originals bound to an origin pair, signed withdrawals and valid expiry or conflict evidence. Verify signatures independently and identify records by `pair`, `owner` and `id` together. Merges can skip versions. Different texts at one version suspend display. A valid withdrawal in that pair takes precedence and permanently closes the ID. Replays, duplicate paths and text suppressed by terminal state generate no sequence.
- `changes({lane,after,limit})` follows §9. Independent `withdraw` and `state` lanes support batches of 1–32 entries from multiple origin pairs. Keep only each post's current state. Expired text no longer propagates. `progress(node,lane)` starts at `{epoch:null,after:0}`. `checkpoint(node,{lane,epoch,after})` persists each canonical origin and lane separately and allows reset on database replacement. The synchronizer checkpoints after the whole batch succeeds and replays after interruption. Repeating the same checkpoint causes no state write.
- `search(query)` reuses post and people search. Post search preserves originals from distinct pairs. People search groups and rotates across pairs, selecting one representative per address. When rank and ID tie, use pair ID code-unit order. Expanding `owner` can reveal two posts sharing an ID in different pairs. Results contain full originals signed by their authors. The agent must separately verify both sites of the original pair.
- `close()` closes the database and releases signing capability. Each change updates the original, index, counters, evidence and sequence in one write transaction. Withhold confirmation on corruption or failure. Never substitute an old database.

**Examples.** A publishes the same ID in two pairs. Editing, conflicting or withdrawing in the first leaves the second unchanged. An original arriving from two neighbors occupies one current position. Returning along a loop creates no additional change. An old version cannot revive the first pair's withdrawn post. Reject single-site posts, conflict evidence spliced across pairs, invalid signatures, premature expiry claims and private messages. A mesh hit alone cannot establish original-pair confirmation.

**Load and fallback.** At 100,000 monthly and 20,000 daily active users, 110,000 texts of 2 KiB require about 215 MiB per copy. Each incoming link carrying 2,000 new texts per day adds about 3.9 MiB daily. Budget about 5,544,000 actions for 504,000 daily searches with five records checked at both sites, plus duplicate paths, initial discovery and mail. All pairs share limits of 150,000 active records, 1,000,000 retained IDs, 256 active posts per address, an 8 GiB main file and existing withdrawal reserves. People search retains its 16,384-candidate and 64 MiB original-record budgets and returns `CAPACITY` on overflow. Each database allows 128 source and lane checkpoints. Throttle additions first, keep withdrawals available and use measurements to evaluate sharding, tiered replication and batch verification. The synchronizer controls network access and neighbor permissions. The index performs no networking.

**Implementation and custody.** Reuse existing admission rules, expiry clock floor, incremental snapshots, FTS5, people cache and rotation. Mesh format 6 separates source progress from local outbound sequences. Node identity follows the mailbox's dedicated key-page storage approach. Files use mode `0600` and depend on POSIX accounts, disk protection and backup permissions. There is no additional encryption inside the database. Node signing and public post signing have separate purposes. Corruption prevents opening. Check the file, database epoch and node identity at open and during use. Recheck the key pair on restart. Explicitly clearing progress to `{epoch:null,after:0}` releases that slot. Checkpoints, cards and local caches cannot establish current origin state.

### Phase 6 measurements · 2026-12-27

Run from the `network-116/` development tree with Node v24.22.2.

```sh
node --test directory/test/*.test.mjs
node directory/measure-people.mjs --mesh
```

All 79 directory tests passed, including 13 new cases for [cross-pair search and propagation](./test/mesh.test.mjs) and [files, signing and restart recovery](./test/mesh-files.test.mjs). They cover shared address and ID, rank rotation, three-site loop replay, withdrawal precedence, conflict, expiry and clock rollback, wrong databases, corrupt signing identity, rollback after lock failure, source limits and retrying identical progress without a database change.

A temporary file merged signed public posts from 5,000 distinct synthetic authors in each of two origin pairs. Each post contained 2,048 text bytes and two keywords. Loading took 10.317 seconds. The 500 independent first pages of 20 covered all 10,000 addresses, 5,000 per pair. All 50 interleaved original-ID retries matched. The round took 855.602 ms including assertions and retries.

The first query took 102.924 ms. The next 499 independent first pages had P95 / P99 of 1.670 / 2.625 ms. Retries measured 1.903 / 2.687 ms. The main file held 48,066,560 bytes. Process RSS before and after search measured 106 / 257 MiB including harness and runtime overhead. These local serial calls used one process, repeated synthetic text and stable groups.

A separate interface check ran six loopback services in one local process with independent temporary files. One author signed a post with the same ID in each of two pairs across four sites. An intermediate index relayed both to an index-only entry point. The root, protocol guide and MCP entry points each found both originals. People search returned one person and expansion showed two posts. The entry point's ordinary directory search remained empty. After the first pair's withdrawal propagated, only the second post remained. This checked storage and interfaces only. It excluded staged shutdown across processes, real communication, cross-region propagation, sustained concurrency and production capacity.
