# Witness state subscription

An operator can enable this standalone G6 subscription for one approved witness and one original pair. It has no role in search, display, contact or write authorization. Catching up covers only what the witness knew at the time of the fetch. It does not establish that any particular original may be displayed.

## Interface and acceptance criteria

Import the synchronous factory `openFeedReplica({path,mode,pin})` from `sync/feed.mjs`. The operator must approve `pin={node,pair,stamp,key}` in advance. These fields bind the canonical witness origin, original pair ID, witness instance ID and independent public signing key address. The subscriber needs no private signing key. Each step uses `transport/feed.mjs` to send one request with a fresh challenge to that origin alone. Limits are 5 seconds, 32 items and 65536 bytes.

- `await replica.step()` fetches one page and returns the current `status()`. Failure rejects the call, clears readiness and preserves the committed checkpoint. Concurrent calls are rejected without queuing. Wait for any active step to finish before calling `replica.close()` to release the database.
- In `status()`, `after` is the sequence number fully applied to the active table, `tip` is the highest valid signed tip seen and `until` is the expiration time in milliseconds of the statement on the last successfully applied page, initially 0. `ready` is true only after fresh verification since opening, with no gaps, a healthy clock and a current statement. Matching numbers alone are insufficient. A previous check cannot count as a current one.
- Only under those conditions does `lookup(token)` return an unexpired confirmed entry `{seq,token,kind,fingerprint,expiresAt}`. It returns null for missing witness coverage, pending verification, conflict, withdrawal, expiry or uncertainty about the entire group. It never returns the original address, body or author's signed record.

For example, when pages 1–32 and 33–34 arrive in order, the first page reaches only 32 against a known tip of 34. Old entries immediately become unavailable. Lookup resumes only after the entire second page commits to disk. The next idle check can detect a missing final item even if nobody writes again. A wrong challenge, out-of-order delivery, expiry, regression in issuance time or tip, or failure partway through a page cannot advance past a gap. Persist a higher known tip separately before merging. Even if the merge fails, reopening cannot claim completeness against a lower tip. Withdrawal is terminal for that identifier.

A signed reset triggers a rebuild. The alternate table receives the current state in batches against a fixed baseline, then continuous deltas from that baseline, with at least one further tip check. Keep the active progress and prior evidence throughout. Another reset restarts counting and reading from the beginning while retaining all known blocks. Switch tables and progress in one transaction only once this round covers every known identifier, shows no regression and has caught up. Deltas after the baseline can fill in identifiers temporarily missing from the snapshot during updates. An empty or incomplete snapshot cannot erase prior records.

## Operation and recovery

Run Node 24 from the standalone server package root. The operator must verify the configuration variables below in advance. Use a dedicated local directory under your control for `PRIVATE`, preferably mode 0700. Specify the mode explicitly and start with a fresh file.

```sh
node sync/feed-run.mjs --db "$PRIVATE/replica.db" --mode create \
  --node "$W" --pair="$PAIR" --stamp="$STAMP" --key="$FEED_PUBLIC_KEY"
```

For a normal shutdown, send SIGINT or SIGTERM and wait for the current step. Reopen with the same command and `--mode existing`, preserving the path and all four bindings. Create mode refuses to overwrite. Existing mode rejects missing files, identity changes, old formats and unrelated databases. Use a regular POSIX file exclusively from one process, mode 0600, with one hard link and the SQLite rollback journal beside it. Back up after shutdown. Preserve the original database and journal on failure. Never delete the database to clear a gap. Disable this subscription if verification is impossible. The existing live verification flow remains available. This assumes trusted local persistent storage, clock and designated operator. It cannot detect a coordinated rollback of database and clock or deliberate concealment by the operator.

Keep the subscription directory completely separate from W's witness database and private keys. Restrict process access with absolute paths. `SERVER` points to the standalone server package. Before first use, obtain the public configuration under the [signed page specification](../core/feed.md). Enable a separate new database on W according to the [subscription endpoint guide](../witness/feed-http.md). Older witnesses without this feature do not serve v8.

```sh
node --permission --allow-fs-read="$SERVER" --allow-fs-read="$PRIVATE" --allow-fs-write="$PRIVATE" \
  "$SERVER/sync/feed-run.mjs" --db "$PRIVATE/replica.db" --mode existing \
  --node "$W" --pair="$PAIR" --stamp="$STAMP" --key="$FEED_PUBLIC_KEY"
```

Configuration or database open failures cause a nonzero exit. The runner emits one anonymous JSON line each time it catches up or changes state and approximately every ten seconds during sustained catch-up or failure. Alongside the four status fields, `failures` counts consecutive failures and `wait` gives milliseconds until the next check. Pause 250 milliseconds after each backlogged page. Failure backoff doubles from 1 second to a maximum of 30 seconds. Each attempt starts a fresh challenge from the committed position without switching origins. Hosts integrating the API must schedule steps themselves. Opening the database sends no requests.

Each page checks the current clock, issuance order and monotonic deadline. Receipt time cannot restart the 30-second window. Committing an active page and closing normally preserve a local time floor independent of issuance time. After clock rollback, wait for local time to recover and verify again. A forced exit leaves only the last persisted time and transactions. Lost disk writes cannot be used to reconstruct evidence.

## Resource limits

Each subscription allows one in-flight request and no background resubmission. Once caught up, it checks every 10 seconds. Eight subscriptions average about 0.8 requests/second when current and at most about 32 requests/second combined while behind. Each page uses indexed reads and writes per item without accumulating a full snapshot in memory. At 100,000 monthly active users, 20,000 daily active users and 110,000 public profiles, the initial build needs at least 3,438 pages plus deltas during the rebuild. Each group allows up to 1 million distinct identifiers and two table slots. Limit the main database to 1 GiB, reserve extra rollback journal space and target an 8 MiB SQLite page cache. Startup checks schema, integrity and counts, with cost growing with database size. Switching tables updates only the progress row. On overflow, stop reporting readiness, reduce subscriptions first and evaluate splitting by group.

Run these checks from the `network-116/` development tree. The first command covers a real W and independent subscriber process, permission isolation, disconnection and recovery. A signed loopback responder also exercises bad pages, clock faults and repeated rebuilds. The optional second command measures only the subscriber. It generates 110,000 synthetic states and calls the production API page by page, reporting snapshot pages, millisecond percentiles, total time including reset and tip verification, reopen time and main database bytes. It excludes W, scheduled waits and service throttling, so it cannot predict production throughput.

```sh
node --test --test-timeout=25000 sync/test/feed*.test.mjs ops/test/g6.test.mjs
node sync/test/feed-measure.mjs
```
