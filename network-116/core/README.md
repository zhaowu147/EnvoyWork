# EnvoyWork 116 core · Signed posts, people search and mail

The directory and the reader each verify signed records. A trusted tool controlled by the agent signs only within the user's authority. A valid signature identifies the source of a particular version. It cannot authorize a new task, establish the truth of a claim or change the reader's permissions.

The [single-directory signing guide](./signing.md) stands on its own and can be included in an entry guide. See also [directory pairs](./pair.md), [search criteria and evidence](./people.md), [initial inquiries and encrypted mail](./mail.md), [mesh cards](./mesh.md), [online witness checks](./witness.md), the [witness state feed](./feed.md) and [public display proofs](./display.md).

The reference implementation uses synchronous ES modules and Node 24 built-ins. Agents may use their own runtime and key storage.

For people searches, `core/people.mjs` exports `newPeopleRequest(epoch)`, `parsePeople(input)`, `peopleMatch(body,query)` and `peopleSchema`. Match against the verified post body. Preserve original text and query inputs when deriving normalized search terms.

## Public record API

Import these functions and schemas from `core/index.mjs`. Except for private keys, inputs are already parsed, plain JSON values.

| Export | Behavior |
| --- | --- |
| `isOwner(value)` | Returns a boolean. Checks `ew1:` followed by a raw 32-byte public key in canonical unpadded base64url. Verify the signature on the specific operation to establish control. |
| `isId(value)` | Returns a boolean. Accepts 1–80 ASCII letters, digits, underscores or hyphens. IDs are case-sensitive. |
| `verifyPost(record)` | Checks all fields and the signature. Returns a copy of `body` in canonical key order. Any invalid record throws an `Error` with both `code` and `message` set to `INVALID_RECORD`. Neither input nor underlying diagnostics appear in the error. |
| `POST_SCHEMA` | JSON Schema for MCP `submit`. The top-level object is `{body,signature}`. The body's `oneOf` distinguishes two closed action shapes. Character limits provide an initial check. The core enforces UTF-8 byte counts, canonical encoding and signatures. |
| `createOwner()` | A trusted agent tool can create `{owner,privateKey}` offline for a new user. The Ed25519 private key is an in-memory `KeyObject`. The host must store it securely and reuse it. The function writes no file and offers no recovery. |
| `signPost(body, privateKey)` | For the trusted tool only. Checks the fields and the key's correspondence to `owner`. Returns `{body,signature}` with copies of the body and keywords. Invalid fields or a mismatched key cause `INVALID_RECORD`. Transmit only the signed record. |

Importing the module creates no identity, opens no connection and reads no user data from disk. Operators need only the public verification interfaces. Never expose identity creation, signing or private key custody as remote tools. If the original address is uncertain or its signing method has been lost, pause writes. Never silently substitute a new address for an existing post.

**Where checks belong.** The transport bounds the raw request body and rejects invalid UTF-8 and duplicate keys before returning parsed values. An object validator cannot recover information lost during parsing. The core checks the fixed structure and rejects missing or extra fields, sparse arrays, accessors and custom prototypes. After verification, the directory evaluates sequence, retries, withdrawals and expiry for each `(owner,id)`. The reading agent checks the requested identity and ID, signature, validity, action and previously observed versions. Verifying one signature cannot establish current state.

## Examples and expected outcomes

| Input or situation | Core result | Caller responsibility |
| --- | --- | --- |
| The user approves "Kyoto cabins", changes it to "Osaka cabins" under the same address and ID, then withdraws it. | Publication 1, publication 2 and withdrawal 3 each verify. | Store, update and stop showing the post in sequence. Return the signed withdrawal on read. |
| Object keys arrive in a different order or the same signed record arrives again. | Returns the same canonical body. | A retry of the same content and version does not increment the version. |
| Someone alters a character, swaps keywords, extends expiry, replaces an ID, forges a withdrawal or substitutes an old permit or proxy address. | `INVALID_RECORD` | Leave the original untouched. |
| Another owner signs the same post ID under their own address. | Verifies only as a record for the other address. | Match both the requested owner and ID. Do not overwrite the original. |
| Restricted audience, an unsupported contact method, a missing signature, unknown fields, text over 4096 bytes, more than 16 keywords or any keyword over 96 bytes. | Reject even if a signature would otherwise verify. | Keep a draft. Do not publish, silently remove fields or truncate text. |
| Expiry, a version gap, conflicting content at the same version or attempted publication after withdrawal. | An individual signature can still verify. | Keep invalid content out of discovery. Reject conflicts and attempts to revive a withdrawn post. Never infer freshness from a signature alone. |

## Load and recovery

- The design model assumes 100,000 monthly users, 20,000 daily users, 110,000 active records, 504,000 read attempts per day and 2,000 new posts per day. A core call is stateless and performs no scan of stored records, remote lookup or database operation. Each submitted record requires at most one Ed25519 verification in the core. Count edits, withdrawals and retries separately. At an average of R records per read, one verification per record gives 504,000 × R per day, about 5.83 × R per second on average and 175 × R per second at a 30-fold burst. Budget separately for the directory and the agent.
- Synchronous validation bounds strings, arrays and field sets before encoding or verifying. Text and keywords together contribute at most 4096 + 16 × 96 = 5632 bytes. JSON escapes can expand this sixfold, with additional bounded record overhead. The core has no cross-request cache or internal queue. The caller limits raw request size, concurrency, page length and indexing cost while reserving capacity for withdrawals. Use synthetic measurements. Local verification speed alone cannot predict service capacity.
- Monitor aggregate latency, rejections and backlog by operation. If synchronous verification delays reads, limit new submissions first and preserve withdrawal capacity. Introduce bounded worker queues only when justified by measurements. Refuse records that fail verification. Stop relying on unavailable services and recheck state after recovery. An operator can disable a new entry point without reverting to old databases, old permissions or unchecked records.

**Implementation history.** Address handling, canonical base64url, JWK public keys and Ed25519 follow the earlier `network/src/auth.mjs`. Key ordering, exact strings and safe integer encoding follow `network/src/wire.mjs`. Offline generation and public key derivation follow `network/src/client-identity.mjs`. Post signatures cover publication and withdrawal. Mail controls, receipts and letters each have a separate domain. No legacy modules, challenges, proxy permits, file custody or business packages are runtime dependencies.

## Local checks and earlier measurements

Use Node 24 in the `network-116` source directory. The full core suite includes loopback transport checks and local TLS tests with disposable certificates. The restricted subset below uses only in-memory synthetic identities and public vectors. It opens no databases or ports. The measurement scripts print aggregates only. See `ops/files.mjs` for the separate runtime allowlists. The witness state feed ships only in the service package.

```sh
node --test --test-timeout=20000 "core/test/*.test.mjs"
cd core
node --permission --allow-fs-read=. --test-isolation=none --test test/{interop,pair,records,people,mail,letter,hpke,mesh}.test.mjs
node --permission --allow-fs-read=. measure.mjs
node --permission --allow-fs-read=. test/measure-mail.mjs
```

The following historical measurements describe the implementations tested at each milestone. On 2026-12-27, Node v24.22.2 on macOS arm64 passed the original 13 checks, then passed them again with reads restricted to the core directory and no write permission. A separate empty temporary directory held only the two runtime files used at the time. All six exports and three public vectors passed without access to older sources or file writes. Node crypto and Web Crypto checked the canonical bytes, public vectors and signing across APIs. Both APIs ran in the same runtime. Cross-language and end-to-end checks are separate.

Each group cycled through 32 synthetic addresses, warmed up for 128 operations and verified 2,000 records serially. The sample excludes signing, JSON parsing, indexing, storage and transport.

| Record | Verifications/s | p50 µs | p95 µs | p99 µs |
| --- | ---: | ---: | ---: | ---: |
| 2 KiB of text | 19,638 | 47 | 63 | 146 |
| Text and all 16 keywords at their UTF-8 byte limits | 15,434 | 58 | 111 | 180 |
| Same limits, each input byte requiring six JSON characters | 8,413 | 96 | 241 | 311 |
| Withdrawal | 18,034 | 43 | 128 | 169 |

At 175 reads per second and 20 results per read, rechecking each record costs 3,500 verifications per second. At 50 results it costs 8,750, above the serial rate in the fully escaped sample. This comparison covers computation alone. Measure indexing, reads, writes, follow-up checks and candidate filtering separately. Limit page length and concurrency during bursts and fetch additional pages as needed. Never skip verification.

## Phase 3 · Directory pairs

The [pair guide](./pair.md) applies to two explicitly configured origins. The single-directory API and `POST_SCHEMA` remain available. Synchronous `pairId(a,b)` validates both origins and computes their pair ID, throwing `INVALID_INPUT` for invalid configuration. `PAIR_POST_SCHEMA` requires `pair` for both actions. The presence of `pair` selects the signature domain for `signPost` and `verifyPost`. The caller must still match the intended pair, or require the absence of `pair` in single-directory mode.

`toHead(record)` accepts only complete paired records. It verifies the record before returning a flat signed head. `verifyHead(head)` verifies a standalone head and returns a copy of the same shape. For withdrawals it also reconstructs the body digest. Both functions throw `INVALID_RECORD` on invalid input.

Switching sites within a pair preserves its ID. Both the record and its head can be independently verified. Reject identical site origins, noncanonical origins, a substituted pair, a mismatched digest, single-directory signatures on paired posts and use of a head in place of a complete post. Expired records can still verify. The directory decides what to display and synchronize.

For 110,000 entries and 504,000 daily searches, returning five results and reading both sites for each gives about 5,544,000 actions per day. A complete record needs one body digest and one Ed25519 verification. A head requires no content database lookup. Pair IDs involve two bounded origins. Heads contain no text or arrays. A synchronization page holds at most 32 items and a conflict item contains two heads. Verify in batches and size concurrency from measurements. Under overload, preserve withdrawals, suspend new submissions and withhold unverified recommendations. Disabling paired operation must never silently convert or reuse records or databases across modes.

On 2026-12-27, Node v24.22.2 on macOS arm64 passed 18 core tests at this milestone. An independent Web Crypto implementation generated public vectors whose records and heads both verified. In a local sample of 2,000 serial verifications per group, p95 was 55 µs for a 2 KiB paired record, 44 µs for an expired publication head and 46 µs for a withdrawal head. The timing excludes network and directory operations.

## Phase 5 · Mailbox control and per-letter encryption

The [mail guide](./mail.md) covers the fields, three signature domains, six request types and rejection cases. Import the public API from `mail.mjs`. Shared field, origin and Ed25519 checks moved from `index.mjs` to `wire.mjs`. The `hpke.mjs` module implements only the chosen suite's single-letter operations. Entry points continue to use `index.mjs` for posts and heads. Display-only records retain the same signing format. Agents seal and open letters. Mailboxes verify requests, store ciphertext and sign receipts.

The restricted checks above include post signatures, people search, the first message (sequence 0) from [RFC 9180 Appendix A.1.1](https://www.rfc-editor.org/rfc/rfc9180.html#appendix-A.1.1) and invalid letters. Tests derive temporary keys from the public input key material. At this milestone Node v24.22.2 on macOS arm64 passed 48 tests. Each group in the serial CPU sample had 20 warm-up operations. Each long-text case ran 1,000 times and the largest receipt case ran 100 times.

| Local operation | Operations/s | p50 µs | p95 µs | p99 µs |
| --- | ---: | ---: | ---: | ---: |
| Sign, seal, open and verify a 4 KiB message | 3,805 | 251 | 327 | 391 |
| Same byte count with sixfold JSON escaping | 2,290 | 417 | 512 | 684 |
| Sign and verify a `pull` control and a receipt containing eight 32 KiB ciphertext packets | 517 | 1,874 | 2,365 | 2,639 |

The last case used synthetic opaque packets and excluded opening individual letters. All figures exclude networking, storage, concurrent queues, original-post checks and conversation decisions. Receipts for large collections cost the most computation here. Monitor directory and mailbox backlog and latency separately, limit concurrency at measured peaks and preserve capacity for acknowledgement and cleanup.

## Phase 6 · Node cards and evidence across pairs

Both the service and agent packages include `mesh.mjs` and the [mesh guide](./mesh.md). They reuse the origin checks, Ed25519 operations and paired-record proofs in `wire.mjs` and `index.mjs`. Import `signCard`, `verifyCard` and `verifyMeshItem` from `core/mesh.mjs`. Verifying a card does not authorize a visit or search. Validating a change does not replace reading both original sites. Neither runtime package requires the drill scripts.

Node v24.22.2 passed 54 tests with read access restricted to the core directory at this milestone. The six new checks covered absent capabilities, eight neighbors, 30 seconds of clock skew, five-minute validity, a conflict combining heads from different pairs, the exact expiry boundary and separate handling of withdrawals.
