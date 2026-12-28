# G6 witness state subscriptions and G7 display proofs

Section 19 of 116 and the state synchronization appendix define this optional endpoint. It defaults to off. When enabled it reports only changes W has observed for its fixed pair of original sites. A feed statement cannot replace a per-post check or authorize display or contact. Observation, checks and refreshes keep their separate v7 paths.

## Configure a feed

```sh
node witness/server.mjs --db "$DB" --origin "$W" --a "$A" --b "$B" --port "$PORT" --mode create --feed-key "$KEY_FILE"
node witness/server.mjs --db "$DB" --origin "$W" --a "$A" --b "$B" --port "$PORT" --mode existing --feed-key "$KEY_FILE"
```

Use a separate new database file for creation and select existing on restart. Startup writes only the usual single line of instance stamp JSON to stdout. The operator provisions a dedicated unencrypted Ed25519 PKCS#8 PEM file for W and distributes the public key, site, original pair and instance stamp through a trusted channel. The file must be a regular file with a single link, owned by the runtime user, mode 0600 and at most 4096 bytes. The process needs only read access to it. It never generates or overwrites the key or writes it into the database. An unreadable file or mismatched identity prevents startup. There is no automatic creation, migration or downgrade on failure. Safeguard the original instance, database, private key and backups.

W still listens only on loopback. Operators must provide HTTPS for external access and restrict subscriber sources. The stamp and challenge cannot authenticate the caller. Keep this endpoint closed to general public queries. Digest identifiers may still be linked to known public originals.

## Optional G7 signed roots

Run Node 24 from `network-116/`. Use the first command for creation and the second for restart. The same variables and signing file permissions apply.

```sh
node witness/server.mjs --db "$DB" --origin "$W" --a "$A" --b "$B" --port "$PORT" --mode create --feed-key "$KEY_FILE" --display-roots on
node witness/server.mjs --db "$DB" --origin "$W" --a "$A" --b "$B" --port "$PORT" --mode existing --feed-key "$KEY_FILE" --display-roots on
```

Only the two options together enable `POST /v9/feed`. Startup fails if `--display-roots` appears alone, takes a value other than `on` or appears twice. An existing G6 database can enable or disable this option with the original key and no format change. A v7-only database cannot convert directly. Disabling the option preserves v7, v8 and the original binding and rejects v9.

Requests match v8 exactly. Responses contain only `{page,seal}`. The page is the full signed v8 response to this challenge. Only a `delta` page with `reset=false,more=false` carries a signed root. All other pages have a null seal. An empty delta can issue a fresh statement for the same position and root. Both signed objects use the same time captured before the read and the same committed position. An old signature cannot extend its own validity. The engineering limit is 30 seconds, subject to an earlier expiry of the original record. A root alone never authorizes display or contact.

v8 and v9 share 40 requests per second and eight in-flight slots. Exceeding either combined limit returns 429. Both enforce 4,096 request bytes, 65,536 response bytes, a three-second in-flight limit and no caching. v7 quotas remain independent. The design assumes 110,000 public records. Only enabled instances build a tree from current state. Committed changes maintain it incrementally so page reads avoid scanning the whole pair. A failed rebuild, update or signature cannot renew an old root. If the tree becomes invalid, stop serving v9 while continuing observations, edits, withdrawals and v8 checks. See [state storage](./feed-store.md) for recovery.

## v8 requests and responses

Accept only HTTP/1.1 `POST /v8/feed` with Host matching W and no query parameters. Require a single Content-Length, application/json, strict UTF-8 and a body of at most 4096 bytes. Reject compression, chunked encoding, credentials, Origin, duplicate fields and noncanonical integers. Requests contain exactly `{pair,stamp,nonce,mode,after,base}`. The pair and stamp must match the local configuration. Each request needs a fresh random 16-byte challenge encoded as canonical unpadded base64url. Clients must never derive trust from a response.

- Start in delta mode with after and base both zero. For subsequent reads, after is the last consecutive sequence number durably processed and base stays zero. Verify the newly signed tip even when no items arrive.
- After verifying a signed reset, start snapshot mode with both values zero. Continue with the first page's base and the previous page's next. Once the snapshot is complete, resume deltas from base. An incomplete snapshot or another reset precludes claiming that the subscriber has caught up.
- HTTP 200 carries only `{body,signature}`. The body contains `v,node,pair,stamp,key,nonce,mode,after,base,tip,next,more,reset,items,at,until`. W signs the entire page with a separate key under the shared feed protocol. It expires 30 seconds after the read begins. Items contain only `seq,token,kind,fingerprint,expiresAt`. They omit author addresses, original signed records, post text, searches and communications. Pages allow at most 32 items and 65536 bytes. Caching is forbidden.
- Reject disabled endpoints, wrong pairs or instances, illegal fields and v7 requests sent to v8 or vice versa. Progress ahead of the tip returns 409, quota exhaustion returns 429 and service failures return 503. Errors contain only a fixed `error` code. A refusal or interruption must leave subscriber progress unchanged. Continue live verification when subscriptions are disabled. Protected databases must retain their signing identity on reopen.

## Load and failures

At 100,000 monthly and 20,000 daily active users, eight idle subscribers checking the tip every ten seconds generate 0.8 requests per second in total. A full snapshot of 110,000 items requires at least 3,438 pages per subscriber. Each instance accepts up to 40 subscription requests per one-second window and eight in flight. Excess requests are rejected immediately without queueing. The feed shares the underlying 256 connections and the existing idle connection threshold. It cannot consume any of the three v7 action quotas. Under overload, restrict subscriber sources first to preserve withdrawals and verification of older versions. Measure by pair before scaling. Local samples cannot establish sustained or cross-region capacity.

## Local verification

Run Node 24 from the network-116 root. See the [shared protocol](../core/feed.md) for request signing and pagination fields and [state storage](./feed-store.md) for formats and recovery limits.

```sh
node --test --test-timeout=25000 'witness/test/feed-http*.test.mjs'
node --test --test-timeout=25000 'witness/test/*.test.mjs' 'core/test/feed*.test.mjs' 'core/test/display*.test.mjs' interop/governance/test/boundaries.test.mjs
```

On Node 24.22.2, G6 passed seven focused tests and 46 combined regression tests. The focused suite starts W in a separate local process. The success case grants read access to the program and signing file and read/write access to a dedicated new database directory. It checks that the key file cannot double as the database or a SQLite auxiliary file. Coverage includes 33 items over two pages, repeated observations, empty pages, reopening the same instance, official client signature verification, rejection of a substituted challenge, withdrawal after both sites confirm, the 4096-byte boundary, progress ahead of the tip and cross-protocol rejection. The 41st subscription and ninth concurrent subscription were rejected while ordinary observations and checks continued. A subscription occupies a slot from request receipt to response closure and aborts after three seconds.

On the same Node version, G7 passed 11 endpoint tests and 70 tests across endpoints, storage, core protocol, transport and package boundaries. A loopback run enabled v9 on an existing v8 database, updated the original after checks at both sites, fetched a proof with the official client and rejected pairing it with old text. Reopening the same instance retained the same root at unchanged progress. Withdrawal restored the empty root. Removing the option left v8 readable. Across both endpoints, the 41st request and ninth concurrent request each returned 429 while v7 still observed withdrawals and served checks. Cross-host operation, external subscriber access controls and long-term capacity remain unverified.
