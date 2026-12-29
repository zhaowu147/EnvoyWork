# One human decision · local acceptance

Use a fresh pair of private stores for each operator. The extracted Node 24 service selects `--rules trade-3.5` explicitly on creation and restart. The reviewer reads, the assigned arbitrator decides and an owner separately requests execution. All accounts and payments in this exercise are synthetic. Never try the new mode on an existing provider.

Run from the trade source directory with a matching source revision. The optional archive argument must match the exact reviewed build. With no argument the launcher first creates its own temporary package.

```sh
set -eu
umask 077
out=$(mktemp -d)
node ops/package.mjs pack "$out/trade.tar"
node ops/package.mjs verify "$out/trade.tar"
for check in journey funded dispute operators decision; do
  node "test/$check.mjs" "$out/trade.tar"
done
node --test --test-concurrency=2 "test/*.test.mjs"
```

## What must hold

- Run an order from each side over HTTP and MCP. Approve the revised offer only. Check both plans, the selected amounts, the named authority and the versioned agreement. Reopening without the chosen rules or changing a binding must fail.
- Verify the protected upload before and after restart, the exact version at 39, 40, 41 and 109 visible events, and a pause without traversing older history. Test exact references, hidden applications, altered digests, operator inspection, revocation and list activity. Read the complete history separately for reconciliation.
- Reject a premature ruling, a stale answer pin, unsupported old actions and the wrong delivery. A submitted answer permits one reasoned decision. A pending cancellation needs a separate explicit choice. Neither silence nor a decision releases funds.
- Lose a response, disconnect only the disposable simulator, restart and recover the original instruction. Check the order and stopped accounting journal against independent figures. Require one fund and one final transfer per order, no advances. Check offline copies without a signing key. The copies are private simulation records and cannot establish live status or authenticate an institution.

Require exit zero and `ok: true`. The bounded exercise reports only aggregate counters, sizes and timing. It does not move a server clock or fill a real store. Use the store suite separately for the exact 72-hour boundary, contention and the 4,093/4,094 event tests. The planning baseline of 100,000 monthly and 20,000 daily users allows 1,000 new orders a day and at most two postings per new order. Recent reads are limited to 20 events. Exact references are limited to 12 event numbers and 24 file versions. Preserve the 4 GiB file and 8 GiB database limits and refuse new funding if headroom is insufficient. Withhold a failing package. Keep both original stores together with their original release.

## Reading the summary

A passing run has one decision, zero advances, one resolution and one full refund. `checkpoints` gives the event counts at which both owners and a delegate independently checked the latest delivery using targeted reads. `maxRecentBytes` is the largest JSON result in those samples, excluding HTTP and MCP envelopes. `headroomBytes` records remaining per-space file bytes after funding each order.

The first operator loses its synthetic ledger during funding and again during execution. `reconcileMs` includes the signed recovery exchange with the restored simulator, excluding process startup. `lostReplies` counts separate response cuts at the decision and refund. Both stopped journals must show one hold and one final entry each. The two CLI exports must reopen offline with four matching receipts in total. All temporary copies and credentials disappear when the launcher exits.
