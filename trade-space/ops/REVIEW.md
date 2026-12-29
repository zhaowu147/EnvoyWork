# Local dispute and operator checks

These are development checks against the verified runtime archive. The financial operations, case roles and decision rules are simulation fixtures. They have no legal or commercial effect. No real account, messaging network or payment service participates.

Run from the source directory with Node 24.22.2 and the system tar utility. The same release must pass its earlier journeys. Keep the source revision for verification.

```sh
set -eu
umask 077
out=$(mktemp -d)
node ops/package.mjs pack "$out/trade.tar"
node ops/package.mjs verify "$out/trade.tar"
node test/journey.mjs "$out/trade.tar"
node test/funded.mjs "$out/trade.tar"
node test/dispute.mjs "$out/trade.tar"
node test/operators.mjs "$out/trade.tar" > "$out/operators.json"
cat "$out/operators.json"
```

## 3.3 · Expected observations

Each case follows one invitation, agreement, confirmed hold and exact translation revisions through HTTP and MCP. Separate local keys represent the buyer, seller, reviewer, arbitrator and delegate. The assigned human role can see only referred spaces. The operator's reviewer alone can read the inspection log. Every consequential action needs its own direct authorization. Messages, links, payment claims and unanswered requests carry no authority.

- Contest the second revision. Exercise earlier holds, cancellation, retraction, stale references, evidence visibility, refusal to answer, an objection and an absent advance. Neither silence nor a single advance can create a ruling. A ruling alone cannot release funds. Check both the exact decision and the beneficiary amounts before execution.
- Disconnect only a new synthetic ledger between calls, preserve the pending reference, restart and reconcile. Separately drop a client response through a disposable relay. Verify each recorded command, independent receipt and balanced result. Reject duplicate effects, competing transfers and access after revocation.
- Run separate mutual resolution and single-advance refund cases. At a 60% seller share on the 100.00 USD example, mutual resolution returns 40.80 to the buyer and 58.80 to the seller. Formal review with both advances returns 41.20 and 59.40. A mutual refund restores all collected amounts and reverses all fees.

## 3.4 · Independent operators

Start two processes from the same verified archive. Use separate trade stores, provider IDs, ports, ledgers, reviewers and arbitrators. Test the same participants on both. Reject cross-provider packets and inspection privileges. Stop the first operator, verify disconnection and continue independently at the other. Never copy an active space between operators. These are two local instances of one implementation on one machine. The exercise cannot establish interoperability across independent vendors or resilience to host failure.

Only anonymous JSON goes to stdout. Redirect that report to a new file in a private directory to keep the summary. The driver uses the packaged CLI to save confirmed receipts in the temporary participant directory, then reopens them offline after shutdown. These copies replace the owners with role labels. Their transaction references remain private and disappear with the temporary stores. For persistent private copies on a trusted host, use the [host commands](../README.md) with `save-receipts` and offline `show-receipts`. The offline check verifies consistency without a network connection. A local copy cannot authenticate the institution, establish current status or authorize another action. Preserve the source ledger for any operational reconciliation.

## Limits and recovery

The planning baseline is 100,000 monthly users, 20,000 daily users and 1,000 new trades per day. Two advances per contested order can add at most 2,000 ledger postings per day to the ordinary funding and settlement load. Use one writer per store, bounded calls, indexed case lists, paged history and the original attachment limits. Report local sizes, observed response times and recovery separately from throughput. Stop new intake before reserve space runs low. Preserve both stopped stores as a pair and reconcile later activity before any restore. A failed build stays withheld. Never downgrade a store or replace a missing ledger.

## Reading the report

Require a zero exit code and `ok: true`. An unsuccessful check reports the last phase and may include a fixed error category and driver line numbers. Never combine incomplete runs. Each command allows one optional archive argument. Omitting it builds a temporary package using the same allowlist and verifier. Supplied archives must match the reviewed source exactly.

- For disputes, expect two resolved orders and one refund. The buyer starts the formal case. After a pause and cancellation, the buyer retracts the first challenge. Both prior restrictions must remain. The buyer withdraws the cancellation and the seller resumes. The replacement case must cite the earlier challenge. Later, an exact ruling alone still cannot settle. A new cancellation blocks ordinary execution. A stale decline or self-decline fails. Only the other owner can sign the exact decline and the execution together. The pending record must survive a restart with the cancellation cleared. The decline stays in the trade history and never goes to escrow.
- The seller starts the other two cases. The mutual case includes prior acceptance of the delivery. Ordinary release remains blocked while the case is active. In the refund case the buyer has advanced 100 units. The seller confirms the refund against the original funding amount of 10,200. The final receipt must return 10,300 to the buyer.
- Expect two `reconciled` commands and two `lostReplies`. The simulator is unavailable for the buyer advance and the final contested execution. The relay drops replies for the seller advance and the mutual execution. Check nine independent lookups against nine journal rows after shutdown. Each row must balance and have the exact expected debit, held balance, proceeds, charges, advance movements and dispute cost. Inspection reads only stopped synthetic databases.
- For operators, expect two separate instances, twelve failed cross-operator reads, three confirmed connection refusals, two offline copies and three receipts. The first order stays funded and disputed. The second one reaches release and closure. Both operators stop and the temporary signing file is removed before offline inspection. On reopening the first operator, compare the original state and history with their pre-outage copies.
- `storeBytes` and `ledgerBytes` sum file sizes after shutdown. `reconcileMs` measures each signed recovery exchange. `fourReadMs` measures each concurrent four-role read burst immediately after recovery, including client and loopback costs. Neither metric isolates internal queue wait or predicts sustained capacity. Investigate sustained queue growth or slow simulator calls before increasing intake. Keep a bounded worker queue and the same recovery guarantees if the synchronous writer later needs replacement.
