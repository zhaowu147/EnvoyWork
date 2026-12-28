# G4 independent state witness

W serves one fixed pair of original sites. It stores author-signed state and cannot publish, edit, withdraw, receive mail or authorize contact. The assistant needs prior permission for that pair, W and its instance stamp. Historical posts can be refreshed only while both sites are bound and online.

By default W exposes only the three original v7 requests. Optional [G6 subscriptions and G7 signed roots](./feed-http.md) are for authorized operators only. Both endpoints share subscription quotas. Signed roots require `--feed-key PATH --display-roots on` together. See [state storage](./feed-store.md) for compatibility, rebuilding and failure handling.

## Startup and requests

```sh
node witness/server.mjs --db PATH --origin W --a A --b B --port N --mode create
node witness/server.mjs --db PATH --origin W --a A --b B --port N --mode existing
```

W, A and B must be three distinct canonical origins. HTTP is allowed only on loopback and the service listens only on local loopback. Operators must provide trusted HTTPS for production access. Start with a dedicated private directory and a file that does not yet exist. Once listening, the first stdout line is `{"stamp":"…"}`. The stamp comes from 16 random bytes. To recover, reuse the original configuration and database and verify the original stamp. A missing, busy, empty, corrupt or mismatched database prevents startup. Recovery never creates a replacement. Safeguard the configuration and backups. W cannot detect an operator restoring a complete older snapshot.

The three JSON POST operations validate single-use challenges, the instance, the original pair and author signatures under the shared protocol. Successful responses use HTTP 200, forbid caching and echo nonce and stamp unchanged.

| Path | Additional input | Additional output |
| --- | --- | --- |
| /v7/observe | head | ok is true after durable commit |
| /v7/check | pair, owner, id | head is a verified valid head or null |
| /v7/refresh | pair, owner, id | W checks A and B online once each and returns the head confirmed in this round or null. Communication failure reports unavailability. |

**Access controls.** The stamp is public. An author signature establishes that the author signed a state. Anyone holding that head can relay it, so the signature cannot authenticate the calling site. The loopback service treats local callers alike. Protect the host and backend port against local proxy bypass. At the trusted HTTPS proxy or private network layer, restrict `/v7/observe` to A and B and `/v7/refresh` to operators responsible for refreshes. Assistants use only `/v7/check`. Preserve W's canonical Host, including any nondefault port, and the prohibition on caching. The program leaves production proxy configuration to the operator and adds no credentials for ordinary users. Before deployment, verify original-site access control, proxy forwarding, external certificates, isolation against bypass and failure recovery separately.

## Verification and failure cases

- W initially records the author's first version without confirming it. Before checking, W reads the state revision for the key and calls `readGuarded` on both fixed sites in parallel. It confirms in one transaction only if both sites return the same valid head and the key has remained unchanged. After confirmation, an assistant can check a public copy by key online with W even when the pair is offline. A single manual refresh can confirm a historical post when both sites agree.
- A higher version immediately invalidates prior confirmation. Different texts at the same version suspend display until a higher version arrives. A valid withdrawal permanently closes the ID even at a lower version. Forged signatures, wrong instances and wrong pairs have no effect. Old or duplicate observations can receive idempotent replies. A refresh must honor new blocking evidence even from just one site. Late replies from an earlier paired read cannot override intervening observations. Time alone never restores validity. Expired heads are withheld.
- If a site write stops after W records a change, the old post stays suspended. Automatic verification retries are bounded. W preserves unconfirmed state for an explicit refresh after the pair recovers. If W is unreachable, refuses access or cannot verify a record, report incomplete coverage. Never initiate contact from an old copy.

## G5 cross-region deadlines

The [shared witness protocol](../core/witness.md) distinguishes three paths. All transport deadlines include connection setup, sending and receiving.

- **Observation.** Each original site sends one `/v7/observe` request per signed head with a 2,200 ms limit. A same-version conflict requires two distinct heads observed serially within 4,400 ms total. The reference assistant's 5,000 ms submission limit stays fixed. If both observations use their full budgets, 600 ms remain for other round trips and processing at the site. W acknowledges processing the signed head. The site's commit depends on its local transaction and W's fallback display depends on confirmation from both sites. A withdrawal recorded by W survives a lost acknowledgment. If the assistant receives no submission result, retain the original signed record, mark it unconfirmed and check with the original site. Never resubmit automatically.
- **Refresh.** One `/v7/refresh` has 3,500 ms total. W sends one `/v7/head` to each of A and B in parallel, allowing 1,900 ms per site and about 1,600 ms for the outer round trip and witness processing. Neither the refresh nor the site reads retry automatically. One successful site cannot enable display. After a lost refresh acknowledgment W may already have confirmed the record. Use a fresh online check for current state.
- **Online check.** Only `/v7/check` allows one serial retry on a new connection with a fresh challenge to the same instance. The first attempt must have received zero HTTP response bytes before a transient disconnect or timeout. Allow 1,600 ms for the first attempt and 2,800 ms total, subject to any earlier caller deadline. Waiting for permission counts toward the assistant's 3,000 ms per item and 8,000 ms per page. Stop if less than 500 ms remain, transport concurrency is full or eight recoveries are already in flight. Refusals, rate limits, invalid replies and empty results never trigger retries. Withhold any item that cannot be verified.

### Idle connections between checks

W can retain an HTTP connection for up to six seconds after a complete successful request. The reference client's four-second idle limit leaves a margin before server closure. Checks about three seconds apart can reuse a connection. Each still verifies a fresh challenge, instance and current state. A wrong instance must be rejected even on a reused connection. No previous result carries over. Headers and body each have a three-second read limit and receiving the entire request has a five-second limit. Operation deadlines remain unchanged.

W accepts up to 256 connections. Above 64 connections, new requests still use the usual quotas and the connection closes after the response. Rejected or incomplete requests also leave no idle connection. At most 64 completed connections can wait for reuse, leaving at least 192 slots for other connections, above the combined concurrency limit of 144 across the three operations. Incomplete requests also consume slots. Shutdown immediately stops accepting connections and closes existing ones, then waits for in-flight checks before closing the database.

## Load limits and recovery

At 100,000 monthly and 20,000 daily active users, if all five people per search need witness checks, six or 60 searches per second require 30 or 300 state reads per second respectively. One retry for every check raises the upper bounds to 60 or 600. The transport module allows 64 in flight including recoveries. Observations, checks and refreshes have separate quotas. Checks against original sites also cap concurrency, backlog and attempts. Responses omit post text and contact details. Plan for 770,000 cumulative IDs in year one and at most one million keys per database. Preserve evidence for old keys and refuse new keys at capacity. Use only new private temporary directories, loopback and synthetic identities for acceptance tests. On shutdown stop scheduling checks, drain in-flight work and close the original database. During incidents suspend fallback display, restore the same instance with its matching database and verify edits and withdrawals. Never revert in place to unprotected writes.

HTTP/1.1 accepts JSON requests with a single Content-Length, at most 4,096 body bytes, 8,192 header bytes and 256 connections. Independent one-second windows allow 600 checks, 120 observations and 40 refreshes, with concurrency limits of 96, 32 and 16 respectively. Excess requests return 429. A site cannot claim a successful commit after a write timeout or incomplete confirmation.

W schedules automatic background checks while waiting for the original pair to synchronize. It tracks up to 1,024 distinct pending keys, starts at most one round roughly every 25 ms and runs at most eight rounds concurrently. Each round sends one fresh challenge to each site within the read deadlines above. Unconfirmed keys get at most six rounds with successive delays of 50, 200, 500, 1,000, 2,000 and 3,200 ms. Duplicate observations never extend the current retry schedule. Changes start a schedule for the new revision. When the queue is full, W durably blocks the old version before refusing new queue entries. Restart restores just one batch of pending keys. Others remain blocked and can be refreshed individually. A communication failure without new evidence preserves verified state. Explicit absence from a reachable site suspends display as a precaution.

The database requires POSIX mode 0600, a single link and exclusive writes. It rejects unrelated database formats. The main file is limited to 4 GiB. New key allocation reserves 64 MiB of pages for existing state. Monitor both file size and cumulative key count. The first-year estimate already uses 77% of the key limit. Verify that new pairs can absorb growth before expanding. Preserve withdrawal and conflict evidence even under storage pressure. These engineering limits have yet to be validated at full capacity, in production or under multi-host failure isolation.

## Local verification

Run Node 24 from the `network-116/` development tree. Tests live outside the runtime package.

```sh
node --test witness/test/*.test.mjs
node --test --test-name-pattern='five real guarded posts' witness/test/server.test.mjs
node --test --test-name-pattern='W keep-alive' witness/test/server.test.mjs
```

G5 passed 18 local tests on Node v24.22.2. The original 13 covered opening databases, rejecting unrelated files and losing file access, wrong pairs and instances, invalid signatures, edits and withdrawals during paired reads, conflicts, clock rollback after expiry, automatic verification after restart, one-sided blocks and refusals, full manual concurrency, 1,024 pending keys and continued reads under observation rate limiting. Three G5 tests counted requests at loopback receivers. They verified that site reads, refreshes and observations never replay after disconnect, observation timeouts preserve withdrawal blocks and a check using a new challenge suppresses a post withdrawn between attempts. Two more tests covered idle connections.

The second command isolates the five-post check. Two independent site files back loopback gateways in one test process. W uses a separate process and file. Five synthetic authors sign their own posts. A submission to one site remains unavailable for display through W. After the other site receives it through the real merge path, automatic verification succeeds, followed by an explicit refresh per key. With both sites stopped and W restarted on the original database, 60 consecutive rounds of concurrent reads of the five keys produced 300 matches to the original signatures. This run used no fixed request rate. It did not test remote latency, a full database, a native HTTPS proxy, cross-host disaster recovery or permission for new contact.

The third command checks connections over loopback HTTP with a separate W process. Before the change, a second check 3,050 ms later opened a new connection and the 65th connection could stay idle. Afterward, the reference client reused the connection at the same interval and opened a fresh one after another 4,300 ms idle. A wrong instance on a reused connection returned HTTP 400. Each of the four checks sent one request. Another test verified challenges and cache prohibitions on 64 connections. While they remained idle the 65th request returned 200 and closed its connection. After SIGTERM, W exited normally and all 64 connections closed. No cross-region link or TLS proxy was involved, so these tests cannot identify the cause of timeouts between regions.
