# Local identity and publishing records

The user's trusted application holds the signing capability and the records needed to resume publication. The publisher handles approval, authorization deadlines, version checks and retry eligibility. Anonymous search works without a host. Give authorized assistants only the methods they need. Never expose the entire host as a tool callable directly by a remote MCP client, a web page or a model.

The interface follows sections 8, 9 and 11 of protocol 116. Public records use [single-directory signatures](../../core/signing.md) or [paired-directory signatures](../../core/pair.md). Letters use a [separate signing domain](../../core/mail.md). The assistant binds and checks the destination and its authorization locally.

## Implementing the host interface

All methods can be awaited. An application can use its own signing service and transactional store. The host decides which assistants may share the same address and records. Connect an existing user to their original signing capability. If only the public address is available, stop. A new user store cannot reestablish control of an old identity.

| Method | Contract |
| --- | --- |
| `openHost({path,create:false})` | Open an existing file under the host's exclusive control. Use `create:true` only for storage the host has positively identified as new. Creation is exclusive and fails if anything occupies that path. |
| `identity()` | Return `{state:'new'}` or `{state:'ready',owner}`. Throw if the state cannot be determined. |
| `ensureOwner()` | Call after approval. Within one transaction, generate and persist the first address or reuse the verified address. Return the address string. |
| `sign(body)` | Sign a publication, edit or withdrawal with the existing address and return `{body,signature}`. This method never creates an identity or exports a key. |
| `signPortable(body)` | Use the same local address in the separate [portable signature domain](../../core/portable.md). Reject legacy formats, expired publications, other owners, operator fields and contact routes. This capability cannot create an address or send a record. |
| `get(node,id)`, `list(node)` | Isolate records by exact directory origin and post ID. A single read returns `null` or `{revision,value}`. Listing returns `[{id,revision,value}]` for that directory. Each value is an independent copy. |
| `put(node,id,revision,value)` | Pass 0 on first write and the last observed revision on update. Success increments the revision and returns `{revision,value}`. Only one concurrent write against the same revision can succeed. The other raises `CONFLICT` and must reread the record. Local revisions are independent of network post versions. |
| `close()` | Repeated calls are safe. Other methods fail after closure. |

For example, two authorized assistants can open the same store and obtain one address. The first can save the signed original and exit. The second can reopen the store and verify the operation by its original ID. A different directory with no records has an empty list.

The [portable publisher](../portable/README.md) reserves `https://portable.invalid` as a local journal partition shared across its approved carriers. This key is never dialed or included in a signature. It uses the existing revision and capacity limits with one row per portable post ID. An unexpected record format stops the operation. Keep the original file for recovery. Reading a public page requires no signing authority or host storage.

Stop if the host cannot establish that a user is new, storage is missing, corrupt or incompatible, the key does not match the address, the caller lacks authority, the store is full, persistence fails or another writer wins. Preserve pending operations. Never change identities or continue sending to work around a failure.

Use the channel's canonical origin for `node`, without a trailing slash. HTTPS is required outside loopback. Use the post ID defined in section 7 for `id`. Before saving, bind approval to the target, original address, post and operation. Retain the original signature in the record. Submit only after `put` succeeds and the saved original has been checked. Errors carry a fixed `code`. Keep paths, text, addresses and keys out of logs.

| Error | Response |
| --- | --- |
| `HOST_MISSING`, `HOST_EXISTS`, `UNAVAILABLE` | Stop and verify the original store chosen by the host. After lock timeout or storage failure, reread before acting. Do not switch stores or submit. |
| `NO_OWNER`, `UNSUPPORTED`, `CLOSED` | Signing is unavailable. Call `ensureOwner()` only in a confirmed new store with authorization. If a feature is unavailable, use an approved implementation of this interface. |
| `INVALID_INPUT`, `INVALID_RECORD` | Check types, target, address, deadlines and the signed body. Changes to approved content require renewed approval. |
| `CONFLICT`, `CAPACITY` | Reread the same record or stop adding entries. Never overwrite unconditionally, evict automatically or resend on this basis. |

## Reference implementation

This optional example requires a trusted application, Node 24 with `node:sqlite` and `process.geteuid()`, and a local file system with POSIX ownership, permission bits and reliable file locks. Local verification used macOS. Native Windows applications, browsers and hosts without these facilities can implement the interface with their own authorized storage and signing services. Retain the permission checks and keep keys out of the directory service. If no suitable implementation is available, keep a draft. Anonymous search never opens a host or loads SQLite and requires no installation of this reference runtime.

### Storage protection and recovery

On a protected local volume, supply a private directory owned by the current user (mode `0700`) and an absolute path to a dedicated file (mode `0600`). Shared directories, hard-linked files and symbolic link entries are rejected. The database stores signing material and operation records without additional encryption. It relies on account isolation, disk encryption, trusted directories and the host's backup policy. Never upload or sync this file or hand it to an untrusted process. Across trust boundaries, grant restricted methods separately through the trusted host and avoid sharing files.

A process with equivalent privileges could replace the entire store with another valid one, restore an earlier snapshot or inspect process memory. The host must determine whether an original address exists and whether storage is truly new. A missing file cannot establish that a user is new. An interrupted first write can leave an unknown file, which the host will refuse to initialize automatically.

The example uses synchronous local file operations. Run it in a trusted host process away from the UI. On open it checks the file format, schema, correspondence between signing material and address, record count and individual record digests. It stores signing material separately and commits it with the first address in one write transaction. Updates to posts leave that material untouched. Address reuse and revision comparisons take place in SQLite write transactions. Close each open host in a `finally` block.

### Resource limits

The planning baseline is 100,000 monthly users, 20,000 daily users and 110,000 directory entries. Each host handles only its user's operations. Anonymous searches create no local database, signatures or writes.

- Across all directories the example holds at most 128 records. Each value is a plain JSON object of at most 128 KiB in compact UTF-8, with a maximum nesting depth of 64.
- A listing covers one directory and returns at most 16 MiB of values. At the entry limit, reject new records and retain existing ones for checks, updates and withdrawals.
- The SQLite main file is limited to 32 MiB, plus the rollback journal. A lock wait is limited to 500 milliseconds.
- For higher demand, supply a larger persistent implementation with paged reads. Verify the original identity and every pending signed record before migration. Never clear the original store, change the address or fall back to a platform service.

Run `node --test assistant/host/test/*.test.mjs` from the source root. Distribution requires only this module's `index.mjs`, `store.mjs` and the shared core. Temporary synthetic databases cover competing processes, recovery after exit, refusal of damaged files and updates at capacity. These checks cannot establish how an external host safeguards keys or handles backups.

## Optional letter signing

`signLetter(body)` synchronously signs with the user's existing address and returns the complete signed letter. The sender must be the owner. Stop if the address is unknown, the sender differs or the letter is invalid. Signing creates no address, exports no private key and performs no encryption or delivery. Letters and posts have distinct signing domains. An authorized postbox holds separate collection and decryption keys. Display-only posts, withdrawals and recovery remain available without opening a mailbox.
