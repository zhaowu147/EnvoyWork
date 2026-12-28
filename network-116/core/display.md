# G7 · Proofs for individual posts in public search

A proof supports public display only. It cannot authorize initial contact, delivery, edits or withdrawals. The witness W, subscriber and assistant each obtain `pin={node,pair,stamp,key}` from approved configuration. These fields identify W's canonical origin, the original pair ID, the 16-byte instance identifier and the ew1 address of W's dedicated Ed25519 public key. Never fill in missing settings from a proof. Assistants need only the core module and can verify proofs without subscribing.

## Interfaces

All calls in `core/display.mjs` are synchronous. Records follow the [pair signature rules](./pair.md). Except for private keys and the iterable used during loading, use plain JSON with exactly the required fields.

| Call | Contract |
| --- | --- |
| `createDisplayTree()` | The original G7 call returns an independent empty tree with a limit of 2,100,000 nonempty nodes and the four methods below. |
| `createDisplayTree({maxNodes})` | G8 allows a fixed limit per pair. The only option, `maxNodes`, must be a safe integer from 1 through 2,100,000. Invalid configuration raises `INVALID_INPUT`. |
| `tree.load(items)` | Load a fresh tree once from an iterable of current items in any order. Require unique sequence numbers and at most one item per token. Supplying only confirmed rows is sufficient. Discard a failed build. To switch snapshots, build a new tree, verify it fully and then swap it in. |
| `tree.set(item)` | Apply one committed change. Remove the previous leaf for this token and occupy the new position only for `confirmed`. Setting an identical leaf again is idempotent. Neither write method returns a value. W and each subscriber enforce continuity, terminal withdrawals and commit order independently. The tree keeps no deletion history. |
| `tree.root()` | Return the current root as canonical unpadded base64url. Even an empty tree has a root. |
| `tree.path(seq)` | Return a fresh array of 53 siblings, or `null` for an unoccupied position. Reject invalid sequence numbers. |
| `signDisplay(pin,privateKey,{tip,root,at})` | W uses the Node Ed25519 private `KeyObject` corresponding to the pinned key. Capture `at` in whole Unix milliseconds just before reading the data. Sign `tip` and `root` from the same committed state and return `{body,signature}`. |
| `verifyDisplay(pin,seal,now=Date.now())` | Check the pinned identity, time window, fields and signature. Return a copy of the verified root statement's body. |
| `verifyProof(pin,record,proof,now=Date.now())` | Verify the author's signed record and `{seal,seq,siblings}`. Return the verified root statement's body. End display at the earlier of the post's own expiry, if any, and `body.until`. |

Invalid records, signatures, times or proofs raise `INVALID_RECORD`. Exceeding tree capacity raises `CAPACITY`. If a tree operation fails, suspend proof issuance, preserve the original database and write protection, then reload and verify the authoritative view. Never interpret failure as an empty root. A stateful caller must separately track the highest progress seen across calls, conflicting roots at one tip, restarts, clock rollback, withdrawals and evidence of newer versions.

Each search result position may carry one proof. A `null` value means the proof is missing. If there is no contrary evidence, live verification is possible within existing permissions. A `false` value means the index rejected this item. Do not restore it from a previous copy for this lookup or treat the rejection as permanent evidence of withdrawal. Neither value constitutes a proof. Reject a post that had already expired when the root was signed or has expired by verification time, even if the root remains valid.

The server-only asynchronous function `readDisplayFeed(pin,{mode,after,base},deadline=Infinity)` in `transport/feed.mjs` generates a fresh challenge for one `POST /v9/feed`. It returns `{page,seal}`. The page is the verified v8 **body**. Only a delta page with `reset=false` and `more=false` carries a complete verified seal with the same pin, tip and timestamp `at`. All other pages require `seal=null`. The v8 call remains unchanged. Both versions share eight concurrent slots and limits of 4,096 request bytes, 65,536 response bytes and 5,000 ms per call, subject to an earlier absolute `performance.now()` deadline. No retries, proxies or redirects are allowed. Errors remain `INVALID_INPUT`, `CONFLICT`, `CAPACITY` and `UNAVAILABLE`.

## G8 capacity and isolation across pairs

For one to eight pairs, the subscriber calls `createDisplayTree({maxNodes: Math.floor(2100000 / pairCount)})` separately for each pair, including replacement trees during rebuilds. With eight pairs, each has 262,500 nodes. Unused capacity cannot transfer between pairs. W and existing single-pair deployments can omit the argument. Load pairs sequentially at startup and allocate only occupied nodes. Count each occupied leaf and every nonempty ancestor once, including shared ancestors. Exclude shared empty digests. An empty tree uses zero nodes, one leaf uses 54, positions 2 and 3 together use 55, and positions 1 and 2 together use 56.

Initial loads and updates check final occupancy before commit. A limit of 54 allows one leaf, repeated writes to it and a complete move to another position. It cannot accommodate a second leaf. With a limit of 55, moving from positions 2 and 3 to positions 2 and 4 exceeds capacity. A `CAPACITY` error leaves the root, paths and position map unchanged. A failed initial load can be retried on the same empty tree. If the tree falls out of sync with committed subscription state, suspend proofs only for that pair. Preserve blocking evidence and the existing database, check capacity and rebuild from the authoritative view. Never sign an old root with a fresh timestamp.

Each subscription permits one outstanding request per pair. Transport shares the existing eight slots. A slow pair releases its own slot on timeout without delaying healthy pairs. Verify the original pair, origin, instance, public key, challenge and page timestamp independently for every signed response. Never reuse another pair's progress or seal. Multiple pairs add no subscription request budget or assistant runtime modules.

### Reproducing capacity measurements

Run the following from the `network-116` source directory. Each run uses 110,000 synthetic current records. The script tests even splits across one, two and eight pairs, then skewed distributions across eight pairs. Each run samples 256 evenly distributed records with genuine synthetic signatures and simulates confirmation digests for the remainder. Each pair generates and verifies proofs only for loaded samples. An over-capacity pair suspends proof issuance entirely. The `excluded` count covers that pair's records omitted from the tree. The source database retains them. The script checks whether predicted and observed capacity failures agree.

```sh
node --test --test-timeout=20000 'core/test/groups*.test.mjs'
node --expose-gc core/test/measure-groups.mjs
```

Count distinct values of `floor(seq / 2^h)` at each height from 0 through 53 and sum the counts to obtain the required node count. The table uses `seq = 1 + i × stride`, starting at `i=0`. With eight pairs, historical gaps affect how many rows fit in each 262,500-node allocation. The value of `maxRowsAtStride` applies only to this starting point and spacing.

| Distribution across eight pairs | Rows in largest pair | Stride | Nodes required by largest pair | Maximum rows per pair at this stride | Pairs suspended |
| --- | ---: | ---: | ---: | ---: | ---: |
| Even | 13750 | 1 | 27544 | 131226 | 0 |
| Even | 13750 | 64 | 110037 | 32807 | 0 |
| One pair holds 90% | 99000 | 1 | 198046 | 131226 | 0 |
| One pair holds 90% | 99000 | 2 | 297042 | 87486 | 1 |

`loadMs` covers cold loads only, including failed attempts. For path retrieval and full verification, `path` and `verify` report counts, total milliseconds and percentiles in microseconds. `proofBytes` measures compact JSON. The `memoryBytes` process samples before construction and after clearing input include overhead such as sampled records. RSS may retain allocations from earlier runs in the same process. Before adding pairs, recalculate existing allocations under the new split. The tree budget excludes databases, logs, ordinary indexes, gateways and other in-flight memory. These measurements cover only the in-memory tree and exclude sustained concurrent searches, database latency and network time.

## Canonical bytes and test vector

Let `H(s)` be SHA-256 over the UTF-8 bytes of a string, encoded as 43 unpadded base64url characters. Below, `+` concatenates strings and `\n` denotes one LF. Omit the BOM, trailing spaces and extra newlines. Sort JSON keys recursively in ascending ASCII order, use compact `JSON.stringify` encoding and allow only canonical safe integers.

- A G6 item contains exactly `{expiresAt,fingerprint,kind,seq,token}`. Compute `token = H(JSON.stringify([pair,owner,id]))`. For `confirmed`, hash the author's signature string directly as `H(signature)` for the fingerprint, without decoding or adding quotes. Use the original expiry or `null`. For `pending`, `expired`, `withdrawn` and `conflict`, both fields are `null` and there is no leaf. An expired confirmation still in the database contributes to the root until cleanup. Verification independently rejects the expired post.
- The empty leaf is `E[0] = H("envoywork.discovery.116.display.empty\n")`. An occupied leaf is `H("envoywork.discovery.116.display.leaf\n" + JSON.stringify(item))`.
- Compute `P(L,R) = H("envoywork.discovery.116.display.node\n" + L + R)` using **43-character digest strings** for both inputs. Then `E[h+1] = P(E[h],E[h])` and the empty root is `E[53]`. Sequence numbers range from 1 through 9007199254740991. Leaf 0 stays empty. At each height from 0 through 52, even positions go on the left and odd positions on the right. Divide the position by two and round down before continuing. Encode an empty sibling only as `null` and restore `E[h]` when verifying. Avoid 32-bit truncation.
- Sign the UTF-8 bytes of `"envoywork.discovery.116.display\n" + JSON.stringify(body)` directly with Ed25519. Encode the 64-byte signature as canonical unpadded base64url. The body key order is `at, key, node, pair, root, stamp, tip, until, v`. Require `v=9`, a nonnegative safe integer `tip`, a positive safe integer `at`, `until=at+30000`, `at<=now+2000` and `now<until`. At `tip=0` only the empty root is valid.

In this synthetic single-leaf vector, position 1 is on the right at the bottom level and on the left at every higher level. All 53 siblings are `null`.

```json
{"expiresAt":null,"fingerprint":"u9u8_7YuCnH-0RS7D7ZD74sjN8YpsI5Kj8gJvSQquoY","kind":"confirmed","seq":1,"token":"TF3Jt3CJBfd_Xl0WMWtd-0JeaMsybc1VqGDpCncHAx4"}
```

| Value | Expected digest |
| --- | --- |
| E[0] | `qjcO0cobSmwXE58IJC8I5JCLL0OJ4ncdOFbWALYQJWo` |
| E[1] | `DKx9W0tugFpc95AZyAhJgZCN0_41VNoUEXS-pz0NMc4` |
| Empty root | `0IGyXtcWi37RpGJooREyYh0uYmVPXuIHImfwUTh9YWc` |
| Occupied leaf | `cdJRhHbAN6KXTLf4gVTW6KWQZ7HvjuR7NrGWWP7J2k0` |
| Single-leaf root | `RVGlFw0KXJvG2p2JLYAG6KaDim-AZNtGhpjRMnzQJIg` |

## Examples, limits and cost

Suppose a token is confirmed at sequence 1 and an edit is pending at sequence 2. Clear the old position immediately. A new confirmation at sequence 3 leaves a path only at position 3. Replaying an unexpired old proof cannot override known contrary evidence. A first-time reader unaware of a withdrawal may still see the old version briefly. That display grants no permission to contact the author.

Reject changes to the author, content, pair, instance, expiry, signature, path or direction. Limit proofs to 6,144 bytes and require `seq<=tip`. Reject unknown or duplicate fields, noncanonical numbers and sparse arrays. Check duplicate keys and numeric spelling during JSON decoding. Verification still relies on the operator's database and clock.

The design baseline is 100,000 monthly users, 20,000 daily users and 110,000 public profiles. Each tree can load up to one million rows and retain up to one million active tokens, with at most 2.1 million nonempty nodes including leaves and root. At startup, build from the bottom up once, computing each nonempty parent once. A change updates at most two 53-level paths. Reading the root requires no traversal. Generating or verifying a path takes 53 levels. At 60 pages per second and five posts per page, the maximum is 300 paths per second. If capacity runs out, suspend proofs first and retain live verification. Sparse data may exhaust the node budget before reaching the row limit.

## Local verification

Run the following with Node 24 from the `network-116` source directory. Runtime packages exclude these scripts.

```sh
node --test --test-timeout=20000 'core/test/display*.test.mjs'
node --expose-gc core/test/measure-display.mjs
```

The measurement script generates 110,000 consecutive synthetic current items. It derives the first 100 from signed synthetic records and simulates confirmation digests for the rest. Under `totalMs`, `generate` and `load` each measure one operation. Other entries each total 100 operations. Separate measurements cover insertion, moving the same token, withdrawal, reading the root, retrieving a path, signing the root and full verification against the original record. The script checks results after each change. The `proofBytes` range covers compact JSON for 100 individual proofs. Process memory samples appear under `memoryBytes`, with `withoutInput` measured after releasing the load input. The script excludes database scans, remote transfers and verification of every author's signature. It cannot establish full-site cold-start time or public network capacity.
