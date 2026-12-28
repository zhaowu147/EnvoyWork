# 116 phase 5 · Standalone mailbox service

Operators enable mail explicitly. The service package includes `mailbox/index.mjs`, `mailbox/store.mjs` and `mailbox/messages.mjs`. It uses Node 24's built-in SQLite and shared signing module. See [Letters and receipts](../core/mail.md) for protocol fields. The service has no access to directories, assistant hosts or other mailboxes. It never decrypts messages.

## Opening and recovering a mailbox

`openMailbox({path})` synchronously opens a dedicated new file or reopens one created by this implementation. It returns `{key,handle,usage,close}`. The site's public signing address is `key`. The service generates its identity once at creation and verifies it on reopen. Reserve `:memory:` for isolated tests.

Use an operator-only directory and restrict database reads and writes to the current user. The service rejects symbolic links, hard links, unrelated databases and file replacement. It never rebuilds an empty file automatically. Do not copy, move or roll back a live file.

Use `openMailbox({path, existing:true})` to require the original dedicated file. Reopening a valid database preserves the signing identity, leases and records, including on paths with spaces. A missing or zero-byte file, another database, failed permission or identity checks, or `:memory:` produces `UNAVAILABLE`. This mode forbids file creation, initialization and replacement identities. SQLite opens with `mode=rw`, so a file that disappears after preflight stays missing. The application can disable mail and keep public services running. After repair, verify the original identity before enabling mail again. Omitting `existing` or setting it to `false` retains the original behavior. Both modes share transactions, limits and recovery checks.

The file store follows the directory's file identity and transaction checks with its own `EWM5` identifier, schema and signing key. As on the assistant host, a separate page holds the signing key. Checks cover mode `0600`, current system user, link count, file identity, SQLite format and schema. Reopening also verifies the key pair, counts and byte totals. Persistent storage requires verifiable POSIX permissions. The site's private key has only file-level protection in the database. Protect the disk, process privileges and backups accordingly.

## Requests and receipts

`handle(input,source)` takes a request validated by the shared module and a nonempty source string observed by the gateway. The site validates first, signs `{key,request:hashMail(input),at,result}` and returns `{body,signature}` only after the transaction commits. Never log connection sources, addresses, ciphertext, plaintext, signed objects or keys.

| Action | Site behavior |
| --- | --- |
| `reserve` | The box owner's signature binds the site key, `box`, `x` and a future `until`. Renewals can only extend the commitment. The owner cannot change `x` while a lease or unexpired record remains. |
| `put` | A first deposit requires a valid lease at both issuance and receipt. Identify each packet by `box` and `mid` and check the full packet digest. An identical retry returns the current state without extending expiry. |
| `status` | Require `box`, `mid` and `digest`. Sign `missing` for absent or expired records with both `until` and `proof` set to `null`. |
| `pull` | Require the owner's signature. Return up to 8 packets, earliest expiry first. Reject replay of the same pull. Keep packets until acknowledgment or expiry. |
| `ack` | Delete the ciphertext and retain `taken` with the recipient's original signed acknowledgment as `proof`. |
| `discard` | At the recipient's request, delete the ciphertext and record `discarded` without proof of collection. |

Only `taken` carries the original signed acknowledgment. Terminal states cannot change into each other. Acknowledging or discarding a packet never stored here returns `missing`. Already stored mail remains available for collection and acknowledgment after the lease ends.

All signed controls and first deposits must have issuance times from 120 seconds in the past through 30 seconds in the future, inclusive. Controls are site-specific. Never reuse a nonce for a different intent. Every packet expires exactly 30 periods of 24 hours after `packet.at`. At expiry, collection stops immediately. Renewing the lease cannot restore expired ciphertext.

For example, after a lost delivery response, check the original identifier and digest for `stored`. Once the recipient's assistant verifies and durably saves the letter, it signs an `ack`. After a restart or duplicate deposit, the site still returns `taken` with the original acknowledgment. Collection grants no permission to continue contact. Each of two designated sites confirms only its own state.

Changing ciphertext under the same identifier or supplying an incorrect digest cannot clear the original. Refusal and collection remain distinct. Forged signatures, controls for another site, stale deliveries and expired leases cannot create records. The site cannot infer the sender, an initial inquiry, refusal or permission to continue from ciphertext. The recipient verifies these separately.

## Capacity and failure handling

The design baseline assumes 100,000 monthly active users, 20,000 daily active users, 5 letters per user per day, 4 KiB of ciphertext per letter and two copies retained for 30 days. That gives about 3 million packets per site and 22.9 GiB of ciphertext across both sites, plus encoding, indexes, acknowledgments and journals. Each site averages about 1.16 new deposits per second plus retries, pulls, acknowledgments and status checks.

- Each box allows 256 pending packets, 2 MiB of pending packet JSON and by default 1,024 unexpired identifiers. Each box accepts up to 32 new packets per Unix minute, with counts persisted in the database. Each ciphertext including its authentication tag spans 17–32,768 bytes under the shared protocol. All new mail shares the limits regardless of encrypted intent.
- Each database allows 250,000 boxes, 4 million unexpired identifiers and 24 GiB of pending packet JSON. The main file is capped at 32 GiB. Ordinary additions leave 128 MiB of spare pages.
- Operations run synchronously in sequence on one connection. External write locks wait up to 100 ms. Overload controls preserve collection, acknowledgment, discard and cleanup paths. A database clock floor prevents observed expirations from reversing if the clock moves backward.

Errors map invalid input to `INVALID_INPUT`, invalid signatures or records to `INVALID_RECORD`, incompatible state to `CONFLICT`, insufficient resources to `CAPACITY` and storage failure to `UNAVAILABLE`. Without a valid receipt, report the operation as unconfirmed. Check the original packet first. Never send plaintext or switch sites without permission.

Under sustained pressure, pause additions and shard by recipient identifier. Verify capacity for new deposits at other sites in advance. Keep existing mail at its bound sites. If service identity or data integrity is uncertain, disable that mailbox and preserve the original database and journals for isolated verification. Logical ciphertext deletion offers no guarantee of physical erasure on storage media or historical copies.

### Source limits and replay protection

The gateway supplies a source of up to 256 bytes. Reject client-supplied forwarding claims. Each open generates a random key for hashing sources. Limits apply in memory per Unix minute with up to 4,096 sources per category. One source may make 60 `reserve`, 240 `put`, 600 `status`, 240 `pull` and 1,024 combined `ack` and `discard` calls per minute. Processes count independently and restart resets source counters. Users sharing an exit may share limits. The gateway must also bound request volume, concurrency and bytes before dispatch.

Persist replay records by `box` and `nonce` through the inclusive endpoint 120 seconds after issuance. Reject identical pulls. Identical `reserve`, `ack` and `discard` requests may recheck the current lease or terminal state. A `missing` response for an absent packet allows a late arrival during the short delivery window. The assistant must keep verification pending. At 32,768 replay records, pause new lease requests. At 65,536, pause new pulls. The hard limit of 98,304 leaves room for acknowledgment and discard.

### Cleanup and transactions

Cleanup runs on open, on every valid request and while idle. Each batch removes up to 64 expired records, 64 expired empty boxes and 64 replay records. The idle interval is 15 seconds, shortened to 250 ms after a full background batch. Closing cancels the timer. Reads check expiration independently. SQLite query plans have been checked for the `queue`, `deadline`, `idle`, `replay` and unique `box` plus `mid` indexes.

Each transaction first cleans up and advances the clock floor, then processes and signs the request within a savepoint. Capacity failures and conflicts roll back the request while preserving cleanup. A failed commit yields no signed receipt. Recheck with the original digest.

## G3 · High-volume recipients

Use `openMailbox({path, existing:true, heldLimit:4096})` to retain more identifiers per box. The only accepted numeric limits are 1,024 (default) and 4,096. The setting applies to the open instance and preserves the database format and signatures. Extra slots hold deduplication records after collection or discard. Pulling without acknowledgment still consumes pending capacity. Each of the 256-packet, 2 MiB and 32-new-packets-per-minute limits applies independently. Site totals, source limits and the 30-day lifetime remain unchanged.

- After 1,024 acknowledgments in one box, the default rejects packet 1,025. Verify the original database and enable the larger limit to accept it. At 4,096 retained identifiers, `CAPACITY` still applies. Acknowledgment cannot release identifiers early. Other boxes can continue within remaining site capacity.
- If a box exceeds the restored default, only new deposits to that box are blocked. Collection, acknowledgment, discard and original packet checks remain available. Never retry with a replacement identifier. Reopening before expiry preserves proof verification.
- If other boxes have a backlog of earlier expirations, prioritize up to 8 expired records blocking delivery to this box within the same 64-record budget. If space remains insufficient, return `CAPACITY`. Later requests and scheduled maintenance continue cleanup.

Ordinary delivery probes up to 65 expired positions in the deadline index. Only a backlog exceeding one batch and a constrained target box trigger a box-specific check. Pending pressure uses the pending index. Identifier pressure uses the unique box and identifier index and examines at most 4,096 identifiers per box. Priority and ordinary cleanup share one budget. A temporary SQLite table tracks the running pending count and rolls back with the transaction and savepoints. Persistent tables, indexes and format stay unchanged.

The local operator process can call synchronous `usage()` for numeric totals `held,pending,bytes,boxes,controls,fileBytes,reusableBytes,usedPageBytes,heldLimit`. The first five include physical records awaiting cleanup. `bytes` counts pending packet JSON. File size uses total SQLite pages, including page equivalents for memory tests. Fully reusable pages remain in the database and do not count as free system disk space. `heldLimit` reports the current per-box limit.

Observation triggers no cleanup and exposes no per-box query or external endpoint. Opening checks pending totals during integrity verification. Transactions maintain them so observation scans neither messages nor leases. If another writer changes the database, stop using these observations. Confirm a single writer, then reopen and verify.

Run `node interop/lifetime/cycles.mjs` in the development tree. With prompt acknowledgment and even delivery over 30 days, the default and expanded settings support 34 and 136 whole letters per day respectively, subject to shared site quotas and other limits. To disable expansion, stop the instance, reopen the original database with its original configuration and verify the identity.

## Local results · 2026-12-27

Run from `network-116/` in the development tree with Node v24.22.2. The service package excludes tests and measurement scripts.

```sh
node --test mailbox/test/*.test.mjs
node mailbox/measure.mjs 10000
```

All 24 tests passed. Two independent fresh databases received the same sealed synthetic inquiry. One site stopped while the other served a pull. Checks covered reopening and separate acknowledgments. The public directory propagated only the original post. Other cases covered lost receipts, retries, identical identifiers across boxes, key changes, incorrect digests, forged signatures, refusal, lease expiry, the 30-day boundary, backlogs, idle cleanup, clock rollback, source and box limits, damaged ciphertext and acknowledgments, lock failure, unrelated databases, file replacement and permission errors.

A single process used a temporary file database with 500 boxes and 20 packets each. Each packet contained 4 KiB of random synthetic ciphertext. Controls and receipts used actual signing and verification. Loading 10,000 packets took 9.864 seconds. Reopening after close took 0.973 ms. Batched collection, acknowledgment and empty-box checks took 7.770 seconds. The table measures synchronous `handle` calls in milliseconds, including site verification, transactions and receipt signing. Overall times include caller-side receipt verification.

| Action | Calls | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: |
| reserve | 500 | 0.489 | 1.522 | 9.530 |
| put | 10,000 | 0.513 | 1.271 | 8.312 |
| pull | 2,000 | 0.589 | 0.805 | 0.929 |
| ack | 10,000 | 0.507 | 0.666 | 0.818 |
| status | 500 | 0.286 | 0.361 | 0.438 |

The main file occupied 63,614,976 bytes after loading and 63,619,072 bytes after acknowledgment. Final resident memory was about 129 MiB. SQLite retains reusable pages, and collection proofs continue to occupy space.

A separate single-process loopback check identified the same mailbox through the root, agent guide and MCP. A packet arrived while the recipient's assistant was closed. After reopening, it decrypted and saved the letter locally before acknowledging. The sender verified `taken`. This check covered only the local service and reference host storage interfaces. Multi-machine concurrency, full database and disk exhaustion, production traffic, physical devices and real user communication remain unverified.
