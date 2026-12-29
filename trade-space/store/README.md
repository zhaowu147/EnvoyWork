# Trade spaces storage

The common storage rules below apply to the 3.1 discussion service and the independent simulations. Read [the 3.2 instructions](#trade-spaces-32-simulation) before creating, backing up or recovering a pair of stores. The [3.3 dispute simulation](#trade-spaces-33-dispute-simulation) adds a separate human role and requires its own new pair.

## Trade spaces 3.5 simulation

Open a fresh pair with `openStore({dir, escrowDir, mode: "create", reviewer, arbitrator, rules: "trade-3.5"})`. Supply the same settings with `mode: "existing"` on restart. Keep the reviewer and the human decision maker distinct. Never change an existing provider's rules. Preserve both directories together as described under 3.2. If either binding fails, stop intake and retain the originals.

The two owners approve a digest binding the price, versions, parties, provider, institution, rules, decision maker and reply window. One owner may challenge after funding. The other may answer once until the human rules. Without an answer the first eligible instant is exactly 72 hours after the challenge event. Silence implies nothing. A decision must name the current reply or zero, cite the approved offer and any challenged delivery, and explain the allocation. A replaced delivery or stale reply fails. The server rechecks the pinned versions. No advance or second decision is available. The read-only reviewer cannot rule.

Either owner can then separately authorize the exact returns. Withdraw your own cancellation first, or explicitly decline the other owner's current cancellation in the execution request. A mutual full refund remains possible until execution starts. A ruling alone moves no funds. For the USD 100 bank example at 60% the original USD 102 funding yields USD 40.80 and USD 58.80. Recover a pending operation by its original reference, including after restart.

Use `recent` with `before: 0` for the newest 20 visible events in chronological order, then use the returned exclusive `next` until null. Use `refer` for up to 12 event numbers and 24 exact file versions in one sorted, deduplicated response. One missing or hidden reference fails the entire read. Both actions require admission, check current grants, and audit operator reads before releasing data. List rows carry a local activity summary. A cancellation cannot hide an executable ruling.

Funding at event 4,094 fails before any ledger call. At 4,093 or earlier, funding must still leave room for the receipt and one direct seller revision of up to 1 MiB. The durable reservation survives restarts and unrelated writes. A failed upload or a delegate cannot consume it. The first successful covered seller upload uses the guarantee even for a smaller file. Final settlement releases any unused space. The ordinary 4,096 limit still applies to additional uploads. Recent capacity describes storage only and is checked again when funding. For 1,000 new orders per day, budget at most two postings each, plus recovery lookups. Unused reservations consume headroom alongside stored versions. Monitor the same disk and provider limits below.

### 3.5 capacity and local checks

The reservations table has one key per unspent guarantee. The 4 GiB decoded-byte limit bounds the table at 4,096 entries. Each consumes 1 MiB of file allowance and a further 64 KiB of database headroom for SQLite overhead in addition to the recovery margin. Funding records the reservation with the instruction. Uploads and final confirmations consume or release it in the transaction that commits the corresponding event. Recovery and audit can spend the soft database margin but cannot use the database pages set aside for outstanding guarantees. No storage check can protect against external disk consumption, media failure or corruption. If availability is uncertain, stop new intake, keep both stores and reconcile the saved reference.

`capacity.eventsLeft` counts ordinary positions, down to zero. The direct seller guarantee remains usable even when control events have passed that boundary. Byte counts include this space's guarantee and exclude other spaces' reservations. Earlier negotiation uploads still share the separate 4 MiB limit. The `reserved` flag identifies a protected upload. `canFund` describes storage admission alone. Check approvals, the deal phase and authority separately. A list page looks up at most 40 latest events and snapshots locally. A targeted read verifies each cited file in turn and returns metadata only. The inspection log retains the cursor or exact references used.

From the `trade-space` source directory, run the new checks or include them in the full store suite.

```sh
node --test store/test/{decision,current,reserve}.test.mjs
node --test store/test/measure-reserve.mjs
```

On Node 24.22.2 the isolated checks used real signed events through 4,093 and 4,094. The latter made zero ledger calls. After interruption, recovery and two control events, the former accepted a full 1 MiB seller revision at position 4,099. Another space filled 63 MiB before the reserved upload. Two queued orders contended for one remaining reservation with a controlled available-block count. A separate accounting fixture checked the 4 GiB boundary without filling the host. The deadline test controls the test process clock. There is no runtime clock option.

At 39, 40, 41 and 109 events the newest view pinned the latest exact revision. In a separate escaped-text sample, 20 recent events encoded to 987,024 bytes and 12 events plus 24 small file references to 600,666 bytes before transport wrapping. A local run prepared 12 funding requests together and executed them serially in 504 ms. Reopening took 37 ms. Six orders used their full uploads and six released them on settlement. The 12 final execution requests took 474 ms. There were 24 ledger postings, including zero, fractional and full seller shares. The stopped trade database occupied 6,639,616 bytes. This is a small single-writer sample, with no transport, physical disk exhaustion or sustained traffic.

## Opening a store

Use Node 24 on a local POSIX filesystem with reliable SQLite locking. Give the service account a dedicated private directory outside the served files. It must own the directory (0700), `trade.sqlite` and any rollback journal (0600, regular files with one link). Keep signing keys elsewhere. The database contains private messages, addresses, audit data and original files in readable form. Protect the disk and backups accordingly.

Call `openStore({dir, reviewer, mode})` in `index.mjs` with the dedicated reviewer's public address. Use `create` once. It can create the final directory under an existing parent and refuses an existing database or journal. Use `existing` for every restart. This checks the application, schema version, rules, original reviewer and database structure. Compare the returned stable random `provider` with your saved ID before serving clients. A missing, damaged or unrelated store must stay offline. Never initialize over it.

One process owns the store from open until `close()`. SQLite holds an exclusive lock with a 100 ms busy timeout, full synchronization and a rollback journal. The startup check reads the database, so allow more time as it grows. The gateway must pass the result of the protocol verifier to synchronous `execute(packet)`. The store rechecks the provider, five-minute time window and current authority for each call.

## Access, history and recovery of a write

- A signed preview discloses the creator, role, rules, expiry and space ID. A request grants no membership. The creator can inspect requests and admit one exact address within 24 hours. Expiry ends admission. The creator can still read and cancel the invitation.
- The admitted person and agents representing that person see only their own application. Filtering precedes pagination. Original sequence numbers can have gaps. In 3.1 and 3.2 the creator retains the application list. In 3.3 and 3.5 both parties' histories exclude other applicants after admission. The operator's dedicated reviewer can inspect all applications after admission. The reviewer cannot enter a space, grant authority, act for anyone else or inspect a never-admitted invitation.
- Grants apply to one owner and space. They allow history, revision downloads, messages and uploads, plus recovery of that agent's own receipts while authorized. Only owners control grants and closure. Closing ends grants immediately. Member history and the reviewer's access to admitted spaces survive closure.
- Each successful write commits its state, event, receipt and any attachment in one transaction. For each file, start at base 0 and then supply the latest version as the next base. A stale base returns `CONFLICT`. The store retains one BLOB per version. History includes file metadata and the digest. A download checks file ID, version, size and SHA-256 before releasing any bytes.
- Keep the request ID before sending. After an uncertain outcome, sign a fresh `{"op":"receipt","target":"ORIGINAL_RID","space":"SPACE_ID"}` with a new request ID, the same actor and the same represented owner. Only the original direct creator can omit `space` to recover a lost creation response. A pending applicant can recover their request while the invitation remains valid. A revoked or expired delegate cannot recover private results. An identical authorized retry with the same actor and request ID returns the saved receipt. Changing the action or represented owner cannot overwrite it. If the outcome remains unknown, inspect current state before attempting another write.
- Lists use an exclusive space ID cursor starting at `""`. History and audit use an exclusive sequence starting at 0. Follow `next` until null. Each page uses an indexed range and returns at most 40 entries. These are live pages. Restart a list from the beginning to include newly added IDs before the cursor.
- Review logs are separate from member events. Each returned list row and every successful reviewer history, download or audit read records the reviewer, server time, space, operation and applicable cursor or file version. Only the reviewer can read `audit`. An audit page is selected before its own access is logged. Review data is released only after the audit write commits.

## Effective local limits

These are operator safeguards for this local build. They carry no fee or user capacity guarantee. All limits apply together. Closure, cancellation and expiry retain the records for the lifetime of the store.

| Resource | Bound |
| --- | --- |
| Spaces per provider | 100,000 total, including closed and waiting spaces |
| Applications | 64 distinct applicants per space, one request per address |
| Delegates | 32 active grants per owner per space, each for at most 30 days |
| Events | Ordinary writes stop at sequence 4,096, counting creation, requests and all other events. Revocation and closure remain possible beyond that boundary. |
| Revision data | 1 byte to 1 MiB per version, 64 MiB across all versions in a space, 4 GiB across the provider, measured after base64 decoding |
| Database | 8 GiB hard file ceiling. Ordinary writes must leave 128 MiB of capacity, limiting occupied pages to 8,064 MiB. Indexes, receipts, audit and other metadata count too. |
| Filesystem | Before creation or new intake, check available blocks for at least 132 MiB, including 128 MiB for recovery and 4 MiB for working space. Allow extra disk for the journal, other processes and backups. |

Excess intake returns `LIMIT` without a partial event. The database guard counts pages in use, excluding reusable free pages. At the intake threshold, existing reads, receipt checks, authorized duplicate acknowledgments, review, revocation and closure remain available. Auditing and owner recovery writes can use the reserve. Actual disk exhaustion or an I/O fault can still prevent those writes. An inspection then fails closed. The free-space check cannot reserve blocks against concurrent filesystem use.

Plan with 100,000 monthly and 20,000 daily active users. At an assumed 1,000 new spaces per day, the space count alone allows 100 days from empty. At an average of 1 MiB of version data per new space, the attachment budget lasts about four days. Watch growth in counts, bytes, audit size, free disk, write latency and refused operations. Plan capacity before the first limit is reached. Pause intake under pressure, retain access for inspection and export, and keep one authoritative writer until measurements justify a storage change. No automatic deletion or partitioning runs here.

## Backup, restore and rollback

1. Stop intake, shut down gracefully and wait for the writer to exit. Save the provider ID, reviewer address, build version and backup time privately. Copy the entire stopped store into a new protected destination, preserving ownership, permissions and any matching journal. Verify the copy against the source. Keep the original untouched. Never copy an active database by itself or delete a journal to force startup.
2. After a crash, preserve the stopped files together before attempting recovery. Open a separate private working copy with `existing` and the original reviewer. Let SQLite recover its journal. Check the provider ID, recent history, known receipts, file digests, grant changes, closures and audit progress. Keep test reads on the working copy because reviews themselves append audit entries.
3. Reconcile every later commit against the latest authoritative store before restoring. A matching provider ID alone cannot prove freshness. A stale copy may reopen a closed space or restore revoked access. If later writes or review records cannot be accounted for, keep intake stopped and preserve both copies. Never run two live writers for that provider.
4. Withhold a failing build. Roll back the executable only after verifying the previous build can read the current schema and preserve all committed data on an isolated copy. Resume with the reconciled store, original reviewer and `existing`. If compatibility is uncertain, leave the service stopped. Other products require no change.

## Reproduce locally

Run from the `trade-space` source directory with Node 24.22.2. Both commands use fresh temporary stores, local signatures and synthetic participants. They clean up their own directories.

```sh
node --test store/test/*.test.mjs
node --test store/test/measure.mjs
```

The first command covers both initiating roles, hidden applications, pagination, grant limits, stale permissions, file conflicts and damage, transaction rollback, contention, process termination after commit and a stale cold backup. The low-space test simulates the available-block count without filling the host disk.

One local run of the second command created 1,000 spaces, with one request, admission and short message each. The 4,000 sequential signed writes took 1,726 ms and the database occupied 3,194,880 bytes. Listing took 25 pages. Adding 64 one-MiB versions to one space took 696 ms. One extra byte was refused. Closing and reopening the store took 16 ms. The reviewer verified versions 1 and 64, and the owner closed the space. The final database measured 70,451,200 bytes, excluding the journal. These figures include local signing and verification for actions. They exclude transport, concurrent traffic, long-term growth and a full 8 GiB recovery.

## Trade spaces 3.2 simulation

Pass a separate private `escrowDir` to `openStore` to select 3.2. Use two empty or new directories under existing parents. Keep them separate, with neither inside the other. Save both `provider` and `ledger` and verify the pair on restart. Without that option the store uses 3.1. Changing modes, swapping ledgers or creating over an existing database must fail. No automatic migration or fallback runs. If initialization stops before both IDs are bound, preserve the incomplete pair for inspection. Only start again in fresh directories after confirming that neither store took any traffic.

An admitted person reads `deal` for the current state. A proposal fixes both parties, the provider, ledger, fee shares, payment choices, text and exact revisions. Both owners approve the same digest. Only the buyer can fund. A command receipt acknowledges the recorded instruction. Coverage begins only after the ledger confirms funding. For example, a delivery can use a revision marked `phase: "funded"` in history. An earlier revision marked `phase: "negotiation"` cannot support a delivery, even if its filename matches. Acceptance locks a delivery. Release still requires a separate buyer decision. Either person's pause or a pending cancellation blocks payment. Mutual full refund remains possible during a pause. Delegates can inspect a deal under an active grant but cannot change it.

The initial command, pending reference and exact ledger instruction commit together. Ledger I/O takes place between SQLite transactions. A verified result and a separate `settled` event commit together. The event identifies the owner who authorized the original command. A reconciliation request has its own event identifying the recovering owner. The reviewer's deal reads are audited. If the process stops or a reply is missing, read `deal`, check the original receipt and use `reconcile` with the pending reference. Either owner can request this lookup. Only a definitive absence permits resending the original instruction. A read or duplicate command never starts another transfer. Always read the deal again after recovery. A pending result blocks another instruction and closure, even if the caller has a command receipt.

The 3.1 limits still apply. Negotiation revisions share a 4 MiB budget inside the 64 MiB space allowance. Each proposal or delivery can reference at most 12 exact file versions. Their stored bytes and digests are checked before use. History pages can end before 40 events to fit the gateway's encoded response budget.

- Ordinary writes and new proposals stop at event 4,096. The remaining steps can proceed against the existing proposal. Beyond that boundary, each owner has separate allowances of 32 additional pauses and 32 cancellation requests. The seller also has 32 additional delivery attempts. Resuming a hold, withdrawing a cancellation, accepting, releasing, refunding, revoking and closing never spend those allowances.
- Each owner can record up to 32 reconciliation commands per space in a rolling minute. The limit survives restarts and leaves the other owner an independent recovery path. If limited, wait for the window to advance and check `deal` again. Never change the transfer reference.
- The trade store stops new funding and ordinary intake at its disk threshold. Covered orders can use the reserve to finish. If the institution cannot confirm an instruction, keep the original pending reference. A genuine disk or I/O failure can still prevent progress.

Use 1,000 spaces and about 2,000 external writes per day as planning inputs. The local reference implementation synchronously waits for a separate ledger process. A normal transfer calls it once. Reconciliation takes one lookup and at most one settlement call. Each child has a two-second deadline. A slow child blocks the operator's other requests. Measure queueing and use a bounded asynchronous worker before production if blocking is material.

Stop the writer and ledger together before backup. Keep both stopped directories and journals from the same cut, along with the pinned IDs and reviewer. Verify a private staged copy of both. Compare all later commands, ledger results, revisions, grants, closures and audits before restoring. Never replace one half of a pair, reuse a stale authorization or downgrade either database in place. Keep both originals offline if reconciliation is uncertain.

Run the combined store tests with `node --test store/test/*.test.mjs`. Run `node --test store/test/measure-deal.mjs` separately from the source root for a small serial measurement using fresh stores. One Node 24.22.2 run exercised 12 spaces, 12 funding instructions, six releases and six refunds in 855 ms. Across 24 signed financial calls the median was 32.0 ms, p95 was 35.7 ms and the maximum was 45.8 ms. Reopening both stores took 30 ms. The stopped trade and ledger directories occupied 262,144 and 40,960 bytes respectively. This sample excludes network transport, attachments, concurrent queues, sustained daily traffic and recovery at full capacity.

## Trade spaces 3.3 dispute simulation

Choose this opt-in mode only with a new private trade directory, a new private simulated escrow directory and a separate human role. Pass the dedicated public address as `arbitrator` to `openStore`. Keep it distinct from the read-only reviewer. Pin it alongside the original provider, rules, reviewer and ledger when reopening. The 3.3 agreement digest binds the selected address. An old digest, an unconfirmed hold or a private transfer cannot authorize work or a dispute. The earlier stores retain their schemas and cannot switch modes.

A challenge refers that one funded space for inspection. The assigned human can list only referred spaces, read their full records and exact files, propose a resolution after the answer, and issue a ruling only after both people respond, at least one objects and both simulated advances arrive. Inspection remains logged after closure. Only the reviewer reads the audit. Neither special address can join a space, take a grant or move funds. Owners can cite earlier shared events in order, excluding applications. Each cited file event identifies one immutable version.

For example, a challenge against the second delivery freezes ordinary fulfillment even if the buyer had already accepted it. Only the opener can retract before mediation. A retraction leaves existing pauses and cancellation requests intact. Both owners can still agree to a full refund. A ruling records the decision. Execution needs an owner to confirm the exact decision, currency, parties and both total returns. Missing replies, missing advances and silence have no automatic effect.

An open cancellation blocks ordinary execution. Its author must withdraw it first. The other owner may confirm the full refund or explicitly decline that exact request when executing an agreed proposal or ruling. In the latter case only, include the current cancellation event number as `decline`. A stale number or an attempt to decline one's own request fails. The signed execution event retains the number. Clearing the request and recording the pending transfer are atomic. The ledger never receives this field.

Keep one current dispute per space, two responses and at most two confirmed advances. Each owner can open up to 32 challenges per space independently. The 4,096 ordinary event limit cannot consume the other person's case, recovery or closure rights. Each new ledger operation uses the original two-commit process. Recover an uncertain advance, execution or refund by the original pending reference. Preserve both stopped stores together for backup and rollback as in 3.2. The simulated ledger never receives dispute reasons or documents.

The first successful challenge places a space in the indexed referral list. Retraction preserves that inspection record and the original messages, files and decisions. A new challenge must cite the retracted challenge number and the current delivery number. The arbitrator can look up their own proposal or ruling receipt with the space and request ID. Those reads are logged too. Only the two owners can request reconciliation.

For a standard USD 100.00 test order with bank channels and equal fee shares, the buyer funds USD 102.00. If both owners accept a 60% seller share, execution returns USD 40.80 to the buyer and USD 58.80 to the seller. A contested ruling at that share after two USD 1.00 advances returns USD 41.20 and USD 59.40. A mutual refund before execution returns the entire funded amount and each confirmed advance to its payer. The snapshot stays funded until the ledger confirms the final operation.

### Local checks

From the source root, run `node --test store/test/*.test.mjs` for all supported modes. The dispute tests cover scoped inspection across 41 referred spaces, a challenged second file version, role and citation failures, both execution paths, cancellation races, per-owner limits, lost local confirmation and a real ledger directory outage in an isolated fixture.

Run `node --test store/test/measure-dispute.mjs` for four groups of three orders. Each group contains one agreed resolution, one ruling after two advances and one full refund after a single advance. A planning day with 1,000 funded orders would require up to 4,000 ledger postings if all orders reached two advances and a final outcome. Failed requests and recovery lookups add calls.

One Node 24.22.2 sample finished 12 orders and 36 simulated ledger postings in 2,240.7 ms. Each group prepared three signed final commands together. Wait time before verification had a median of 46.2 ms and a maximum of 159 ms across all 12. For the 11 uninterrupted final commands, median service time was 55.3 ms and p95 was 121.5 ms. Including queueing, p95 was 233.5 ms. At this sample size p95 is the maximum. The interrupted execution took 34.8 ms to reopen both stores and 112.6 ms to reconcile. The stopped trade and ledger directories occupied 413,696 and 102,400 bytes. These short serial calls exclude HTTP, attachments and sustained load. The synchronous process still blocks later requests during a slow ledger call.
