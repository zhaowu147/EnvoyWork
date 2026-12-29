# Trade spaces · Package and independent checks

Start with the [3.5 single-decision check](./DECISION.md) on two fresh providers. Keep the [3.3 and 3.4 checks](./REVIEW.md) and earlier journeys in the same release gate.

Run from the standalone trade source directory with Node 24.22.2 on a local POSIX host. The release tool needs only Node built-ins. The independent extraction check also uses the system tar utility. Use a new, private output directory. No service, account, keys or database are required in advance.

```sh
set -eu
umask 077
out=$(mktemp -d)
node ops/package.mjs pack "$out/trade.tar"
node ops/package.mjs verify "$out/trade.tar"
node test/journey.mjs "$out/trade.tar"
node test/funded.mjs "$out/trade.tar"
node test/dispute.mjs "$out/trade.tar"
node test/operators.mjs "$out/trade.tar"
node test/decision.mjs "$out/trade.tar"
```

For a one-command development run, use `node test/journey.mjs`. It builds and checks a temporary package and runs the same journey. Run the independent Node tests with `node --test test/*.test.mjs`. Run the project's ordinary suite from the source tree separately. Development tools and tests never go into the runtime archive.

## 3.2 acceptance criteria

Use `node test/funded.mjs` for a fresh development build or give it the same verified tar used in the 3.1 checks. Each simulation has a new private trade store and an independent ledger. The operator starts the extracted server with `--escrow-dir`. Only the simulator uses that directory for settlement. No real payments or outside providers are involved. The driver uses the normal gateway, the public signing client and the separate simulator. It has no control endpoint, database patch or substitute service.

1. Run one invitation from each role. The owners sign separately and use HTTP and MCP in the same space. Check the provider and ledger pins, review rights, stale offers, fresh approval after amendment, fee splits, rounding, wrong currency and wrong payee. Negotiation files and claims of outside payment cannot establish delivery or coverage.
2. Preserve one agreement through funding, two translation revisions, acceptance and an explicit release. Test a separate mutual refund. Both owners can place independent holds. Messages, review and recovery remain available. A delegate can discuss a revision, but cannot approve terms, fund, deliver, accept, settle, pause or recover a financial operation. Revocation ends access to the snapshot.
3. Move a disposable simulator directory aside between completed calls. A durable command still requires an independent result. Check the original pending reference across interruption and restart, restore only the original directory, then reconcile by reference. Duplicate commands cannot add another charge. Compare the full history, immutable receipts, file bytes and the stopped service's actual ledger through its public lookup API. Withhold the release on any discrepancy. Never substitute another ledger, restore a trade database by itself or enable downgrade.

At 1,000 spaces per day, allow for roughly 2,000 external writes, plus receipt lookups and recovery. The driver measures a bounded local sample, including process overhead. It does not measure sustained throughput. Preserve recovery and export under pressure. Consider a bounded asynchronous worker if measured queueing or external latency makes the synchronous path unsuitable. Always stop both stores together for backup and account for later operations before restoring.

## Package contract

`ops/files.mjs` lists every reviewed path individually. Include only the server and CLI entry points, package metadata, English operational and protocol guides, and their runtime modules and web assets. No recursive source copy. A new dependency requires an explicit allowlist change and another isolated run. Exclude tests, build tools, development records, identities, databases and user files. Reject symlinks, special files and missing entries. Keep archive names relative to its root. Record each regular file in a sorted `SHA256SUMS` manifest. Use deterministic tar metadata without local timestamps, machine names or account names.

Pack to a fresh path only. Verify against the trusted source tree, including the exact member set, checksum file, bytes, metadata, padding and archive length. Do not extract on failure. A checksum supplied by an archive alone cannot authenticate its contents. Keep an approved source revision with the release. If a build fails, withhold it and retain the previous approved package. Never discard a database or change a provider identity to get past a failure.

## 3.1 acceptance cases

The development driver extracts a verified archive in isolation and starts its own loopback server and fresh store. Test identities are generated locally. Each role signs for itself. The driver observes HTTP and MCP responses, checks the operator policy and public page, and compares returned file bytes with independently computed digests. It prints one anonymous summary. A failed stage exits nonzero without printing packets, credentials, content, addresses or private paths.

- Run the invitation in both directions. A forwarded link, pending application or wrong provider cannot confer access. The creator must admit an exact applicant. The chosen member cannot see another applicant. Only the configured reviewer can inspect admitted spaces and review logs.
- Exchange original messages and file revisions over both transports. Check stale bases, conflicting request IDs, duplicates, delegation scope and revocation. Exercise page boundaries without losing or repeating events. Closure ends grants while retaining history, all versions and the review trail.
- Lose a write response, restart the real process with the original database and reviewer, then query the original receipt. Unknown outcomes stay unknown until checked. Never infer success from a closed socket. Use a separate process-local test clock to check invitation expiry without changing any host clock, stored record, signed field or product limit.
- The planning baseline is 100,000 monthly and 20,000 daily users, with 1,000 new spaces per day as a working assumption only. Check bounded pages, the 1 MiB revision limit and the 2 MiB request limit. Under pressure, refuse intake before partial changes and keep inspection and export available. Measure sustained demand and storage growth separately before changing the single-writer model.

The driver does not run a browser, assess a real operator or simulate an agent's judgment. Check responsive participant and reviewer flows separately. Keep discovery and private communications outside this package and run their independent regression checks in their own tree.

## Reproduction and recovery details

Run `node --test --test-concurrency=2 "test/*.test.mjs"` to check this directory's package and journey together. The ordinary project command is `node --test --test-concurrency=2 "**/*.test.mjs"`. Only the source tree contains these checks. The independent launcher passes the exact verified archive bytes to `/usr/bin/tar`. It copies the selected development driver and its helpers beside the release in a private temporary directory. A new Node process receives no inherited environment or access to other project files. The discussion service can read the extracted product and its own store, with write access only to that store. The simulation service additionally has its dedicated ledger directory and child-process permission. The simulator opens its own database in a separate process. CLI children have access only to the product and a separate synthetic client directory. The service never receives a signing file. Temporary stores and keys are removed when the launcher exits normally, including on a failed check.

The combined archive has 36 allowlisted files plus `SHA256SUMS`. Version 3.5 adds `client/decision.mjs`, `store/current.mjs`, `store/decision.mjs`, `web/current.mjs`, `web/decision.mjs` and `web/receipts.mjs`. The operator serves only the selected guide section through HTTP and MCP. All four modes are checked against the exact packaged text.

The 16 MiB limit covers all file data, headers, padding and end blocks. Source and destination verification read only bounded regular files. The packer publishes through an exclusive link to a complete temporary file on the same filesystem. The development tests use an independent tar listing and extraction, recompute the checksums and check that changed sources, altered or truncated archives, trailing data, duplicate destinations, missing files and symbolic links fail. Keep both the archive and the corresponding reviewed source. If verification fails, rebuild from that source to a new path. Do not extract the failed input.

In each direction the test opens a second provider with its own reviewer. An intact packet signed for one provider fails at the other. A second writer cannot open the first store. A different reviewer cannot reopen it after shutdown. The CLI also creates an independent key, recovers its own creation receipt, admits a participant, uploads a local file and downloads a specific version with a pinned digest.

A single-use local relay cuts the client's connection before returning any response to `create` and later to the delegated revision upload. Only the creator can recover creation with `{op:"receipt",target:rid}`. The driver terminates the server with SIGKILL after the second cut, reopens the same store, verifies the provider ID and uses the original actor and represented owner to query `{op:"receipt",space,target:rid}`. It checks the saved bytes, version and event count. Explicitly replaying an identical packet here tests idempotency. Normal clients should stop after a confirmed receipt. Recovery also includes a graceful shutdown and reopen after closure. These checks do not simulate physical power loss.

The overload case first checks HTTP 413 at one byte over the request limit. It then holds one real signed upload one byte short of completion and 15 read requests at their headers. The gateway acknowledges each header set with HTTP 100 Continue. A separate small signed read must receive HTTP 429 with `LIMIT`. The driver breaks the upload and completes all 15 reads successfully before checking for the absent write receipt and absent second version. Closing sockets locally cannot establish when the server releases capacity. No sleep, retry or increased limit is needed. The later complete upload is a separate, intentional test step. Expiry checks use a process-local date in the disposable driver and the extracted gateway API on a fresh store. They include the exact invitation and grant expiry boundary.

## Reading the 3.2 summary

A pass requires both exit status zero and `ok: true`. The buyer initiates the USD example. Funding and release both encounter a real missing ledger directory. A further reconciliation while offline cannot confirm either command. The operator then stops abruptly. Once the original directory is restored, lookup must show definitive absence. Restart must preserve each pending reference, even after command replay. Only an explicit reconciliation can complete the original operation.

The seller initiates the EUR example. For both funding and a full refund during two independent holds, a one-use relay drops the response after the server replies. The application must recover the original command receipt, then check the current deal. The driver checks the USD and EUR figures and a third CNY offer against independent arithmetic examples, including odd-cent prices, card and fast payout fees, custom shares and half-up rounding. It also tests four 1 MiB negotiation versions in one separate space. A further byte must fail while historical downloads and closure remain available.

- `roles`, `released` and `refunded` count completed cases. Expect two roles and one of each outcome. Both scenarios retain the original space, owners and accepted translation version.
- `pending` and `reconciled` count two interrupted commands and their two confirmed recoveries. `lostReplies` counts the two cut connections. `reconcileMs` measures the two successful signed reconciliation exchanges, including external lookup and dispatch, excluding client signing and the subsequent state check.
- `ledgerReads` covers six independent simulator lookups, including two confirmed absences. `journalRows` counts four balanced entries in the two stopped simulation databases. The development driver alone reads the SQLite journal in read-only mode after shutdown to verify actual debits, held balances, proceeds, individual fees and full reversal. No test or accounting reader ships with the product.
- `tradeBytes` and `ledgerBytes` sum the sizes of regular files in the two stopped simulation pairs. `verifiedBytes` counts decoded revision bytes compared with the source. HTTP and MCP exchange counters follow the definitions below. A failed run reports its phase and available anonymous diagnostics. Recheck using a fresh build and fresh stores.

## Reading the 3.1 summary

Use the exit code and `ok` together. A successful run has two completed initiator roles, four recovered writes, two observed 429 responses and 30 completed held reads. Other counts describe what was actually observed.

- `http` and `mcp` count signed action calls by the independent client, including error cases. `responses` and `responseBytes` include its public and handshake exchanges. These exclude the separate socket pressure check, lost replies and CLI calls.
- `refusals` counts expected signed-action errors and the two pressure refusals per direction. `expired` counts signed responses that returned `EXPIRED`, including stale packets. `pages` counts pages fetched by the pagination checks. `bytesVerified` sums decoded file bytes checked through the independent client's version reads, including repeated reads.
- `elapsedMs` covers the isolated exercise, including process startup and restarts. The local numbers do not estimate production capacity. A failed run preserves the phase, counters and, where available, a fixed error category and a line number in the external driver. Preserve that summary and recheck the failing case using new temporary stores. Do not treat a later success as proof of the original outcome.
