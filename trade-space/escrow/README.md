# Simulated escrow for Trade 3.5 and earlier providers

This local fixture has no connection to a bank or payment network. Only the trade store calls
`openEscrow({dir,mode,provider})` from `index.mjs`. Use a dedicated private directory, a 32-digit
lowercase hexadecimal provider ID and either `create` for a fresh ledger or `existing` for the
original ledger. The synchronous result exposes `id`, `settle(instruction)`, `lookup(reference)`
and `close()`. Pin the returned ID to the provider in the trade store and check it on every restart.

## One human decision under 3.5

Choose `openEscrow({dir,mode,provider,arbitrator,rules:"trade-3.5"})` explicitly for a new
3.5 ledger. Pass the same rule and public arbitrator address on every restart. This schema
uses SQLite user version 3 and binds both values in `ledger`. An omitted rule selects
the older 3.2 or 3.3 behavior only. An incompatible restart fails without migration.

Use the ordinary funding, release and full refund shapes below. After an authorized decision,
`execute` adds exactly `case,decision,sellerBps` to the common fields. Pin the challenged
delivery sequence (zero when absent), earlier than the case. Require a later decision and
an integer seller share from 0 to 10000. Pass the original price. The simulator recomputes
the quote and adds `allocation` after `at` using `allocation35`. Never submit a proposal,
advance, fee, return total, answer, reason, evidence, decline or second decision to the ledger.
The trade store checks the human's authority, answer, timing and evidence, then the owner's
separate authorization. The ledger verifies the matching hold, references and amounts.

The 3.5 journal permits at most one funding and one final row per space. Its seven amount
columns are the same as 3.2. No advance or arbitration fee column exists. Execution credits
the exact buyer and seller returns, clears held seller net and reverses each unretained
charge. For the standard USD 100.00 bank example and 60% seller share, the final deltas
in the order below are `4080,-9800,5880,-80,-80,0,0`. They sum to zero.
To check a stopped synthetic ledger, open it read-only and bind a single space ID.

```sql
SELECT stage,buyer,held,seller,escrow_fee,platform_fee,payment_fee,payout_fee
FROM entries WHERE space = ?;
```

## Common interface

A separate Node process runs `ledger.mjs` for each call. It alone opens `ledger.sqlite` for service
operations. Use the following common fields via local pipes. Never send attachments, messages, private
keys, approval packets or user-supplied receipts.

```text
{provider,ledger,space,agreement,reference,op,buyer,seller,amount,currency,plan,escrowBps,platformBps,payment,payout,delivery}
```

Use the original price in integer hundredths for every operation. The institution recomputes the
[quote](../protocol/README.md). Use a new 32-digit lowercase hexadecimal reference per instruction.
A single `fund` with null delivery places a hold. A matching `release` carries the accepted positive
delivery sequence, or a matching `refund` with null delivery reverses the entire hold. Each returns
the original instruction plus `quote` and `at` in Unix milliseconds. An identical retry has the
original result. A new hold for the same space, mismatched replay, changed terms, early release
or second outcome must fail. Lookup returns the recorded receipt or null for a confirmed absence.
An inaccessible or replaced ledger must throw, even on a lookup of an unknown reference.

For an isolated outage drill, finish a call and rename the entire ledger directory on the same
filesystem while the trade process stays up. Authorize a simulated payment. Check that the intent
remains pending and reads still work. Move the original directory back to its original name without
replacing anything. Reconcile the same reference. First look it up and only on confirmed absence
resubmit the identical instruction. Never create a replacement ledger during recovery. Test a lost
response separately by discarding a successful result and looking up the original reference.

Plan for 1,000 spaces and about 2,000 external writes daily. Each lookup and space check uses
an index. Bound pipe sizes and process lifetimes. Keep one SQLite writer per ledger and reserve
space for existing obligations. Back up both stopped stores together and reconcile any later
operations before restoration. The child blocks the caller while running. Measure latency and
queue depth before any production use and move to bounded asynchronous workers if required.

## Accounting and failure handling

One SQLite transaction stores a receipt and its signed account changes in the same
`entries` row. Here a negative entry is a debit. `receipt.amount` is the original covered
price, while `held` tracks the net amount available to the seller after fees. The buyer and
seller columns are deltas for the addresses in that receipt. The original instruction always
selects one currency. No conversion is possible.

| Operation | buyer | held | seller | escrow_fee, platform_fee, payment_fee, payout_fee |
| --- | ---: | ---: | ---: | --- |
| fund | −buyerTotal | +sellerNet | 0 | Each charge is positive or zero |
| release | 0 | −sellerNet | +sellerNet | All zero |
| refund | +buyerTotal | −sellerNet | 0 | Negate each original charge |

Every row sums to zero. The reference is the primary key. A unique index on `space,stage`
admits one `fund` and one `final` row. The singleton `ledger` row binds one provider
and counts open holds. The transaction updates this count together with the journal.
The ledger validates the economics, identities and hold. The trade store separately enforces
owner authorization, proposal approval, acceptance and refund consent. An operator with local
file access remains trusted. There is no independent real-world attestation.

Use a directory owned by the service account with mode 0700. The database and rollback journal
require regular private files with mode 0600 and one hard link. The running handle pins directory
and database device and inode numbers, the provider and the random ledger ID. Existing mode
never creates a file. Reopening a trusted stopped backup requires the original provider and
ledger IDs and reconciliation with the matching trade data. File identity checks cannot detect
a deliberate in-place rollback by someone with control of the host.

The synchronous call starts a fresh Node 24 process with an empty environment, a 32 MiB
old-space limit and filesystem permissions for its modules and ledger directory. A parent using
Node permissions must allow child processes. The child has no permission to start another
process. Requests are limited to 8192 bytes, replies to 4096 bytes and the SQLite busy wait
to 150 ms. Each call has a 2 s process timeout, including startup and the open-time SQLite
consistency check. Reconciliation can require two calls. Slow storage can make a ledger
unavailable even when its data remains intact. A timeout can occur after commit.

Malformed instructions return `INVALID`, foreign bindings `DENIED`, and competing or
mismatched instructions `CONFLICT`. Insufficient space can return `LIMIT`. Missing files,
unexpected results, timeouts and lock failures return `UNAVAILABLE`. Treat any failed
external call as uncertain in the trade process. Keep its exact pending instruction and
original reference. No automatic fallback, client receipt or newly generated reference can
complete it. The initial budget caps the database at 2 GiB. Before taking a new hold, check
for 128 MiB of headroom plus 16 KiB per outstanding hold including the new one, both on disk
and below the cap. This is a reserve estimate. Monitor actual disk space and stop new intake
early. Settlement and lookup remain available within the remaining physical limits.

## Optional 3.3 ledger

For a fresh 3.3 store, pass the arbitrator's public trade address as the additional
`arbitrator` option to `openEscrow`. Supply it again on every restart. The ledger pins it
as `ledger.arbitrator`, uses SQLite user version 2 and refuses either direction of a
mode change. The 3.2 schema remains at version 1. Ordinary funding, release and refund
without advances retain their old instructions and receipts.

All instructions refer to the same funded price, channel choices, agreement and parties.
Keep the original price in `amount`. Append only the fields specified below in the listed
order. Each receipt adds `quote,at`, then `allocation` for execution and refunds with
advances. Never forward reasons, evidence, cancellation declines or client approvals to
the simulator. A signed `execute.decline` belongs only in the trade event.

| Operation | Additional fields | Required match |
| --- | --- | --- |
| deposit | `case,proposal,payer,fee` | One 100-unit advance for that owner, with the challenged delivery or zero. |
| execute | `case,proposal,decision,sellerBps,buyerDeposit,sellerDeposit` | Preserve the challenged delivery. The proposal alone requires zero advances. A later ruling requires both advances. |
| refund with advances | `case,proposal,buyerDeposit,sellerDeposit` | Null delivery and every recorded advance. Compute the allocation at zero seller share without a review charge. |

The first advance pins the case, proposal and challenged delivery for later advances and
execution. A refund matches the case and proposal. The simulator compares every declared
advance with its own journal and refuses a plain refund or ordinary release that would
strand an advance. The trade store checks actual challenges, responses, consent and human
decisions. The ledger can verify the sequence relationships and required postings but does
not see the underlying signed case history.

For a read-only check of a stopped synthetic ledger, inspect the following columns.

```sql
SELECT stage, buyer, held, seller, escrow_fee, platform_fee, payment_fee, payout_fee,
       buyer_deposit, seller_deposit, arbitration_fee
FROM entries WHERE space = ?;
```

There is one `fund`, up to one `buyer_deposit` and one `seller_deposit`, and at most
one `final` row. A deposit debits its payer and increases the corresponding deposit
column by 100. Execution credits each party's full return, clears held seller net and
all deposits, reverses unretained charges and credits `arbitration_fee` with 100 only
for a ruling. Check that the ten deltas on every row sum to zero and that all three
held balances total zero after settlement. A joint refund reverses every prior column,
even after just one deposit. An interrupted call is recovered by its original reference.
Replaying the same instruction must return the original receipt without adding a row.

At 1,000 new trades per day, a fully contested workload adds at most 2,000 advance
writes per day. A space has at most four indexed postings. Preserve the existing
process, pipe and file bounds. Reserve three times the original per-hold storage estimate
for the two additional rows. An unresolved case keeps its hold indefinitely.

## Local checks

From the source tree, run the following commands. The tests and timing driver use only fresh
temporary directories, synthetic trade addresses and simulated amounts. The driver accepts
1–100 spaces and defaults to 32. In 3.2 each space gets one hold, one payout and two verified
lookups, in sequence. No retries or warm-up calls are discarded. Percentiles use the
nearest rank. Times include the child process and exclude the initial open.

```sh
node --test protocol/test/*.test.mjs escrow/test/*.test.mjs
node escrow/test/measure.mjs 32
node escrow/test/measure.mjs 16 dispute
```

One local Node 24.22.2 run, 32 spaces, grew the database from 16,384 to 81,920 bytes.
Random IDs affect page occupancy. These figures describe a small sequential sample.
They do not establish production capacity, concurrent throughput or network latency.

| Operation | Samples | p50 ms | p95 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: |
| fund | 32 | 30.32 | 32.49 | 32.70 |
| release | 32 | 30.68 | 32.77 | 35.62 |
| lookup | 64 | 30.32 | 31.93 | 32.40 |

The optional `dispute` run uses pairs of independent 3.3 spaces. Both instructions in
each phase are ready at once. The driver measures wait until each synchronous call begins
as `queue`, separately from the call time. Each space receives a hold, two advances and
one execution. All four results are looked up by reference and compared to their original
receipts. A local Node 24.22.2 run with 16 spaces grew the ledger from 16,384 to 159,744
bytes. The following wait times describe this two-item test queue only.

| Operation | Samples | p50 ms | p95 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: |
| fund | 16 | 30.14 | 33.53 | 33.53 |
| deposit | 32 | 30.88 | 33.43 | 35.24 |
| execute | 16 | 30.91 | 32.84 | 32.84 |
| lookup | 64 | 30.38 | 32.61 | 32.85 |
| queue | 64 | 0.00 | 32.17 | 32.54 |

The `decision` run measures a fresh 3.5 ledger. Use the following command from the
source directory.

```sh
node escrow/test/measure.mjs 32 decision
```

The same two-item batches use one hold and one single-decision execution per
space. The driver closes and reopens the ledger after each batch, retrieves both
receipts per space by reference and checks exact equality. It reports the largest
compact JSON receipt sizes before transport wrappers. A local Node 24.22.2 run
with 32 spaces grew the database from 16,384 to 212,992 bytes. The largest funding
and execution receipts in this sample were 699 and 976 bytes respectively. These
are observations on synthetic instructions, not limits on valid receipts.

| Operation | Samples | p50 ms | p95 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: |
| fund | 32 | 29.24 | 30.49 | 30.68 |
| execute | 32 | 29.24 | 30.87 | 31.18 |
| lookup | 64 | 28.81 | 31.06 | 31.88 |
| reopen | 16 | 27.97 | 31.00 | 31.00 |
| queue | 64 | 0.00 | 30.49 | 31.18 |
