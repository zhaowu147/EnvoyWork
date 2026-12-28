# 116 section 11 · The assistant's local mailbox

Call `openPostbox({path,create:false,host,channels})` to open the user's mailbox synchronously. Use `create:true` only for authorized first use. This may call `ensureOwner()` on the same host. Always reopen the original file with the original host. Stop if the address is unknown, the file is missing or damaged, creation would overwrite a file, or the database belongs to another application. Searches and publishing posts with contact disabled require no mailbox.

## Routes and consent

- `owner` is the user's public address. Mailbox controls, decryption and signing as the original author use separate keys. Pin the origin, service verification key and methods of one or two approved channels. Use only sites on both the route and the approved channels. Never connect through an unsolicited link.
- `await reserve(until)` requests a signed storage commitment from each site. Check the operation, public keys, box identifier, expiry, request digest and timestamp against the request. The returned route includes only verified sites. If all fail, the call throws. Reopening preserves the box identifier and encryption public key.
- `route()` synchronously returns the latest confirmed route while valid, or `null`. `owns(route)` checks the local box identifier, encryption public key, each site and the scope and validity of its commitment. Keep the mailbox bound to the same host before asking the user to approve publishing contact details. A public route allows an initial inquiry only.
- For an initial inquiry, set `to = basis.owner` inside the letter to address the original author. Set `box = contact.box` on the envelope and encrypt with `contact.x`. Use the other party's signed `reply` route for replies. Its sites still require local permission. Never select a replacement site from a public post.
- To receive only, call [the chat API](../chat/README.md) through `chat.receive()`. It sends no automatic reply. Incoming mail grants no authority. The trusted application checks existing permission before replying, rejecting or ending a conversation. Discarding invalid ciphertext sends no rejection letter.

## Sending and receiving

`prepare(body,route)` synchronously asks the host to sign with the original address and seals the letter for the specified route. `open(packet)` synchronously checks the box, decrypts the letter, verifies the signature and recipient, and returns only the letter body object. The conversation layer handles consent, original post checks, timing, deduplication and saving before acknowledgment. The service receives only encrypted packets or controls signed with the separate mailbox key.

| Call | Result and handling |
| --- | --- |
| `await send(packet,route)` | Submit identical ciphertext to each eligible site. |
| `await status(packet,route)` | Check only the original identifier and digest. |
| `await pull()` | Return `{packets,available,total}` with up to 8 packets per site. Merge packets with the same identifier and digest. Compare `available` with `total` and explain gaps to the user when they affect the conclusion. An unreachable site gives no evidence of an empty mailbox. |
| `await ack(packet,discard=false)` | Acknowledge only after local decryption, recipient and conversation checks, signature verification, deduplication and durable storage. Use `discard=true` for confirmed invalid or refused packets, without issuing proof of collection. Leave packets pending if verification or storage is temporarily unavailable. |

Both `send` and `status` return `{status,copies}`. Count only verified storage or collection receipts from individual sites. Collection also requires a matching `ack` signed by that box. It proves delivery to the recipient's assistant only. The user's reading, reply and consent to continue remain separate questions. Report `unknown` without a trusted receipt. Check a lost receipt before retrying. Never change the identifier, redirect the packet or send plaintext.

Before cleanup, persist a task for each site with only the site, identifier, digest, issuance time and action. Keep the original site and key for offline targets. A later pull automatically resumes cleanup after reconnection. Stop retrying when retention ends. The acknowledgment result reports sites that confirmed cleanup in `available` and all committed sites in `total`.

For example, after two sites commit, send the same ciphertext to both. If one receipt is lost, count one copy until the second site confirms the original digest. The receiver saves first, acknowledges at the reachable site and completes cleanup on the next pull after reopening. Previously stored mail remains available for collection and acknowledgment through the original box after route expiry.

Reject incorrect service keys, mismatched requests or identifiers, expired commitments, forged collection proofs, unauthorized sites, a different host and stale revisions. Earlier approval of a post with contact disabled grants no permission to enable inquiries.

## Checking an initial inquiry before receipt and acceptance

Call synchronous `office.allowsPost(record,local)` only when receiving an initial inquiry and deciding whether to accept it. It checks the signed candidate, the user's original address, valid contact details and the current directory group. It reads the original host's publication records by post ID for both sites even when only one is online. A standalone directory checks its own records only.

A locally signed higher version, withdrawal, conflicting version with the same number or explicit disabling of contact returns `false`, regardless of site availability. With no local record, a valid original signed by the user can still be verified. If a read fails or local evidence cannot be verified, the call throws `UNAVAILABLE`. Leave the inquiry pending until verification succeeds. Accepted conversations follow their own consent, expiry and termination rules.

For example, if one site has accepted a withdrawal or an edit disabling inquiries, reconnecting only to a stale peer must still block the old inquiry. With no contrary evidence from either site, a surviving site can still supply the signed original.

## Local records and recovery

Synchronous `get(id)`, `put(id,revision,value)` and `list()` store conversation state locally. Keys contain 1–80 ASCII letters, digits, underscores or hyphens. A missing entry returns `null`. Creation requires expected revision 0. Updates require the current revision. Mismatches raise `CONFLICT`. Reads and writes return independent copies of `{revision,value}`. List entries also include `id`. Values must be plain JSON objects. Call `close()` on the mailbox and close the host separately.

The reference implementation uses Node 24's built-in SQLite and [host file protection](../host/README.md). Use local storage with POSIX permissions, ownership checks and reliable locking. Other trusted applications may implement an equivalent interface. Give the host and mailbox different absolute paths. Pass the same host instance to the publisher and mailbox. Reopen the original host first, then its mailbox. Run these calls only in a trusted local process.

Use a dedicated private directory with mode `0700` and files with mode `0600`. Protect the system account, encrypt the disk and secure backups. The database has no additional encryption. File permissions cannot protect against malicious programs with equivalent privileges or restoration of an old snapshot. Preserve the original address, mailbox keys, commitments, pending cleanup tasks and conversation records when shutting down or replacing the implementation. Never upload, share or log message text, personal identifiers, keys or tokens.

On reopen, verify key pairs, signed commitments and conversation record digests. If recovery fails, disable the original local mailbox. Never replace it with an empty database.

## Resource limits

At 100,000 monthly and 20,000 daily active users sending 5 letters each per day, retaining both ciphertext copies for 30 days uses about 22.9 GiB across the services. Each assistant handles only its user's authorized mailbox.

- The local store allows 128 rows of up to 1 MiB each. A list can contain 128 MiB of JSON plus parsed objects. At capacity, reject additions and retain updates and cleanup. Larger hosts should use transactional storage with paginated reads.
- Each instance handles up to 8 concurrent asynchronous actions and 8 calls in flight per site. Each wait lasts up to 5 seconds. A timed-out call keeps its slot until it actually returns.
- Each pull has two waits per site. First retry up to 8 cleanup tasks, then fetch up to 8 packets. Keep cleanup pending for unseen packets during the original delivery window to catch late copies. At 4,096 pending tasks, reject additions and resume cleanup on the next pull.
- The main file is capped at 160 MiB plus the rollback journal. Write locks wait up to 500 ms.

## Local verification

Run from the development source root. Tests use temporary private directories, synthetic keys, in-memory mailboxes and loopback connections. The runtime package excludes them.

```sh
node --test assistant/host/test/*.test.mjs assistant/publisher/test/*.test.mjs assistant/postbox/test/*.test.mjs
node --test assistant/chat/test/original.test.mjs assistant/chat/test/journey.test.mjs
```

Coverage includes delivery to one or two sites, collection proofs, lost receipts, expiry, service key changes, reopening after disconnection, deferred cleanup, signed originals, publication previews, the 1 MiB and 128-row boundaries, concurrent revision checks and file corruption. Separate chat cases cover all three entry points, initial inquiries and acceptance with one surviving site, and existing conversations continuing under their own permissions after contact is disabled. Device protections, external backups and peak production traffic remain unverified.
