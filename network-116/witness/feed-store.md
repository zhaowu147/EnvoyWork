# G6 witness history and recovery, G7 signed roots

## Store interface and isolation

In `openStore({path,node,a,b,mode,feedKey})`, the operator supplies a separate Ed25519 public key address as `feedKey`. Creation fixes the format. Omitting the key creates version 1. Supplying it creates version 2 and pins the public key. Existing protections for the original pair, site, instance and files still apply. Version 1 has no automatic migration and no `feed` method. Version 2 must refuse to open with a missing or different public key or under an older program. The feed signing private key stays outside the database. The calling layer separately checks the instance stamp, pair and feed signature.

Version 2 provides synchronous `store.feed({mode,after,base})` and returns `{base,tip,next,more,reset,items}`. One transaction reads up to 32 items and the pair's latest sequence number (`tip`). Each item contains only `seq,token,kind,fingerprint,expiresAt`. Only `confirmed` entries carry a fingerprint and the original expiry. Pages omit post text, addresses and signed heads. A token may still be linked to a public post.

- Start `delta` at `after=0,base=0`. Pass each `next` as the following `after`, keeping `base` at zero. Each page continues the event sequence. Even an empty final page carries the current `tip`. A cursor ahead of the tip causes a conflict. Invalid cursors are rejected.
- Start a `snapshot` with `after=base=0`. The first page fixes the current `tip` as the baseline. Continue with that `base` and the previous page's `next`. The scan returns current states in ascending order of each ID's last change. Gaps are valid and the final page has `next=base`. Edits or withdrawals during the scan can move IDs out of range. Stage the snapshot locally and apply consecutive deltas after the baseline. Treat the result as incomplete until caught up.
- Only the latest 65,536 events remain. If the delta starting point or snapshot baseline has fallen outside recoverable history, the store returns `reset=true`, empty items, `next=after` and `more=false`. Take a fresh baseline without skipping the gap. Retain known blocks, including withdrawals. Pair progress alone never authorizes display of a post.

## State transitions and resource limits

Observations, matching reads from both sites, new evidence from one site, explicit absence at a reachable site, conflicts, expiry and withdrawals use the existing state write path. Each durable change updates the current state, the ID's last change number, the pair's consecutive sequence number and a compact event in one transaction. Duplicate observations, unchanged checks, invalid signatures and rolled-back transactions consume no sequence numbers. A withdrawal observed by W enters the sequence even if the originating site loses the acknowledgment. Trimming events preserves current state. Old heads and late replies from paired reads cannot revive a withdrawn ID.

The original expiry applies independently. Individual checks record expiry through the existing path. Each feed request also uses the expiry index to clean up at most 32 items. Subscribers must suppress expired items even during a backlog. Deltas use the event primary key and snapshots use the current state sequence index. Each reads at most 33 items to detect another page. Read transactions end within the request. On open, the store checks the schema, matches the cumulative revision count to the tip and checks the retained interval for gaps. This work grows with the number of current states. A feed cannot guard against an operator concealing records or restoring a complete old backup.

At 100,000 monthly and 20,000 daily active users with 110,000 public records, each initial rebuild takes at least 3,438 pages per subscriber. Eight idle subscribers polling every ten seconds generate about 0.8 requests per second in total. Limits remain one million IDs, a 4 GiB main file and 64 MiB reserved for existing IDs. Under pressure, restrict subscriptions and new IDs first, preserve withdrawals and measure before distributing load across pairs. During recovery, keep the same database and public key. Suspend claims of complete progress until recovery. Never substitute an empty database or revert to an earlier write path.

## G7 signed roots for the same view

Only a fully configured W may enable `openStore({…,feedKey,displayRoots:true})`. The option defaults to off. When enabled, synchronous `store.displayFeed({mode,after,base})` returns the internal pair `{page,root}`. The page has the usual `store.feed` structure. The root is a string only on a final delta page that requires no reset. See the [feed endpoint](./feed-http.md) for HTTP signing and usage conditions.

On open, the store reads the latest `confirmed` evidence for each ID in sequence, including expired records still awaiting durable cleanup. Only committed state changes move leaves. Display always respects the original expiry independently of cleanup. Pending checks, conflicts, withdrawals and cleaned-up expirations remove the old leaf. Each transaction collects uncommitted events and discards them all on rollback. A successful commit updates the tree synchronously in sequence order. A change at an original site adds at most one event and a page of expiry cleanup adds at most 32. An unchanged state leaves the tree untouched. Each position must correspond to a single root. A failed commit at an original site cannot undo a block already recorded by W.

The [shared proof tree](../core/display.md) uses a 53-level index with limits of one million rows and 2.1 million nonempty nodes. On a progress mismatch, maintenance failure or capacity breach, discard the entire in-memory tree and stop v9. Preserve committed observations. Tree overflow reports CAPACITY. Other build or maintenance failures report UNAVAILABLE. v7 and v8 can still handle intact records. Use the original protocol for verification and cleanup first. Once resources and evidence are sound, restart with the same database, pair and public key to rebuild. Restarting never reuses an old root or issue time. Preserve withdrawals and the original database. Disabling optional proof issuance leaves write protection in place.

## Local verification

Run from the `network-116/` development tree. The manual retention check runs separately from routine tests. It uses private temporary files and synthetic signatures, closes resources and cleans up on success or assertion failure.

```sh
node --test witness/test/feed-store.test.mjs witness/test/store.test.mjs
node --test witness/test/*.test.mjs core/test/feed*.test.mjs
node witness/test/feed-store-limit.mjs
node witness/test/measure-display.mjs
```

On Node 24.22.2, G6 passed 11 store tests and 42 combined witness and feed protocol tests including the store tests. Coverage included reopening, rejecting identity and format changes, edits and withdrawals mid-scan, expiry backlogs, late checks and refusal to open truncated stores. When an advanced cursor aborted a request after expiry cleanup, the state, events and tip rolled back together.

The manual check starts with 33 withdrawals and one pending ID at baseline 34. It alternates matching reads from both sites with explicit absence at a reachable site, using the same synthetic signed head. Each change goes through `store.reconcile` with the normal thresholds and no direct table writes. At tip 65,536 the sequence remains readable from zero. One more event requires a rebuild. Exactly 65,536 changes after the baseline, a subscriber can still resume the snapshot and read 2,048 consecutive delta pages. One additional change signals a reset for both the original baseline and the corresponding delta starting point. After reopening, replaying a newer version of a withdrawn ID leaves it withdrawn.

G6 committed 65,571 changes. A read-only count after close found 34 current rows, 65,536 events and a 5,656,576-byte main file. The check took about 21.8 seconds including reopen and page verification. The G7 rerun added a second reopen with signed roots enabled. A stale start required a reset with no root, while the tip returned the current root. That run took about 17.3 seconds. Load conditions varied between runs, so the timings do not support a speed comparison.

G7 added five store tests. Edits, withdrawals, conflicts and cleanup triggered through v8 update the tree. Rollbacks leave it unchanged. Expired confirmations awaiting cleanup remain in the root. A damaged signed head in an isolated file and a sequence gap in the derived tree both prevented incomplete roots from being issued. Tests did not saturate the node limit.

The final command creates a real G6 file with 4,096 synthetic confirmations and reopens it with G7 enabled. One local run took 177.641 ms to open and build the tree. Across 64 empty page reads including signing, P95 was 0.080 ms. The 32 matching two-site state updates took 15.013 ms including commits. A signed empty response used 876 bytes. A page with 32 confirmations used 6,091 bytes, including 413 bytes for the additional root and envelope. Measurements exclude the network and client signature verification. This sample cannot establish performance at one million IDs, under sustained concurrency or across regions.
