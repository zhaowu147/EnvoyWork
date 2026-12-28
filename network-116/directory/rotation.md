# People search rotation and short-lived sessions · 116 §10

Each open directory calls `createRotation(epoch)` with a fresh random epoch. It runs `page({query,now,collect,resolve})` synchronously within one consistent read view. The result contains only `{records,cursor}`. The directory adds the original `mode` and `requestId`. Ordinary post searches bypass rotation.

## Allocation and retries

1. Supply normalized people criteria as `query` and the directory time in milliseconds as `now`. The module checks the epoch, 13-digit timestamp and random segment of the request ID. IDs last 120 seconds from issue, with up to 30 seconds of clock skew into the future. Expired IDs, IDs from a previous opening, changed criteria, page size or owner, and mismatched cursors all produce `INVALID_INPUT` without advancing rotation.
2. Only the first page of a new ID calls `collect()`, once. The directory supplies a complete read-only array of `{slot,revision,owner,id,rank}` references. By default, a people search has one representative post per address. For a specified `owner`, expand all matching posts by descending rank, breaking ties by ascending ID. Expansion leaves shared positions unchanged.
3. Store only a keyed digest of normalized `must` and `prefer` to identify ordinary criteria. Visit ranks from highest to lowest. Shuffle each rank's addresses uniformly at the start of a round. Each independent first page advances that rank only by the positions it allocates. Page size, input order, changes in other ranks and a replacement representative at the same address and rank leave the group's position intact. Membership changes can trigger a reshuffle. Finish the remaining positions before crossing into a new round. Skip addresses already on this page and keep them available in the unallocated part of the new round.
4. Call `resolve(ref)` again before returning each record. Only complete, current originals with valid signatures qualify. Expired, withdrawn, revised or hidden records resolve to `null`. Each query tracks its own order, assigned pages and unassigned positions. A retry rechecks the original page and fills gaps in order from unassigned positions. It cannot take addresses allocated to another page. New posts and revisions enter only new queries. Neither retries nor continuations move shared positions.
5. Finish collection, verification and capacity checks before publishing all in-memory changes together. Synchronous execution prevents another first page from interleaving. If collection or verification throws, the directory handles the error and this allocation never takes effect. If transport fails after allocation, retry with the original ID.

## Examples and limits

With A alone at the highest rank and B through G tied below, three independent pages of three each include A every time and each of the other six exactly once. Five concurrent first pages of 20 cover all 100 equally ranked addresses. When page size does not divide group size evenly, check that each complete round covers everyone and no page repeats an address. After page two has been issued, withdrawing someone from page one cannot cause a retry of page one to take someone from page two. Changing a required group or page size under the same ID must fail.

The design assumes 100,000 monthly active users, 20,000 daily active users and 110,000 active posts. The directory can supply up to 16,384 people per query. Each page holds 1–20 records. Queries advance by index through a shared group order stored in chunks of 128 positions. Updating an address copies only affected chunks. Earlier queries keep their original versions. Rotation caches no post text, signatures, raw terms or exposure counts.

Each open instance defaults to 4,096 requests, 32,768 assigned pages and 262,144 references across shared orders. Shared criteria expire after 120 seconds of inactivity. The next valid search reclaims expired state. Closing the directory releases all state.

At about 5.83 independent searches per second, expect about 700 requests over 120 seconds. Different large groups need separate orders. Just 16 orders of 16,384 people exhaust the reference budget. Frequent membership changes can reach it sooner as old and new orders coexist. Excess requests return `CAPACITY`. Groups stay complete and valid IDs remain available. Measure peak demand before adding capacity or partitioning by criteria. Keep identical criteria on the same rotation position. If people search is disabled, retain post search as a separate option without silently switching modes.

## Local checks

Run from the development tree under `network-116/` with Node 24. The first command tests synthetic references. The second includes directory reads and writes, versions, signatures and transaction failures. The service package excludes tests and measurement scripts.

```sh
node --test directory/test/rotation*.test.mjs
node --test directory/test/people*.test.mjs
```

One local run used 10,000 synthetic references in one rank. The 500 first pages of 20 covered every address exactly once. All 500 retries reproduced their pages. Initial rotation took 7.76 ms. Subsequent first pages and retries took 0.063 and 0.014 ms at P95 respectively. The round took 22.51 ms. Heap usage rose by 5.40 MiB and resident memory by 5.86 MiB, including pages and counts retained by the test. This sample excluded directory search, signature verification and transport.

A second run used the public directory API with a fresh in-memory database and 10,000 independently generated signing addresses, each with one short signed post. The 500 pages covered every address and all 500 retries matched. The first query took 31.98 ms. Subsequent first pages and retries took 1.042 and 0.987 ms at P95 respectively. The round excluding retries took 510.31 ms. Heap and resident memory rose by 10.12 and 31.38 MiB respectively, including the harness that retained all results.

A separate temporary-file run used 10,000 posts with 2,048 bytes of text and two keywords each. The first query took 114.450 ms. The next 499 first pages took 3.826 ms at P95, and 50 retries took 3.106 ms at P95. These single-machine samples cannot predict production peaks.

## G3 · Concentrated traffic

`createPeopleSearch(epoch, pair, sessionLimit = 4096)` and `createRotation(epoch, sessionLimit = 4096)` accept only numeric limits of 4096 or 8192. Each directory or mesh index independently caps sessions and active criteria pools at the selected value each. Page and shared-reference budgets and the 120-second lifetime remain unchanged. At 60 new IDs per second, 120 seconds require about 7,200 sessions. Client clocks running ahead or repeated pagination may exhaust capacity earlier. Route additional demand to other entry points. To revert, stop the candidate process, remove the option and reopen the original database. IDs from the previous process expire.

Each session and each nonempty pool occupies one expiry heap position. Sessions expire by issue time, even when IDs arrive out of order. Pool access uses nondecreasing local time. Refreshing a pool removes its original position before inserting the new deadline. Each search checks the heap head and reclaims expired items. With nothing due, the check costs constant time. Simultaneous expirations still require releasing individual references. Rotation's `usage()` returns only five numbers, `sessionLimit`, `sessions`, `pools`, `pages` and `references`. They include expired state still held while idle.

At capacity, existing IDs can still reread and continue within the remaining page budget. Out-of-order expiry releases only due entries. The 8,193rd new ID at the higher limit, a full active pool budget or exhausted references must reject new allocations without changing prior assignments. Empty results consume an ID and page but create no shared pool.
