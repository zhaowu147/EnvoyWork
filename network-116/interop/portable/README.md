# Portable public post acceptance

Run from `network-116/` with Node 24 and two trusted, independently staged packages.

```sh
node interop/portable/run.mjs --server-root "$work/server" --assistant-root "$work/assistant"
```

To make both inputs from the same reviewed checkout, use a new private directory.

```sh
work="$(mktemp -d)"
node ops/package.mjs pack "$work/server.tar"
node ops/package.mjs stage "$work/server.tar" "$work/server"
node ops/package.mjs --assistant pack "$work/assistant.tar"
node ops/package.mjs --assistant stage "$work/assistant.tar" "$work/assistant"
```

The driver checks package manifests before loading the staged assistant or starting a service. This detects changed files. The caller is responsible for trusting the builds. The driver has no external target option. Each run uses temporary loopback ports, independent private databases and synthetic owners. No signing key, post, query, origin, path or raw exception appears in the report.

## Expected behavior

* Use a bidirectional A–B–C chain with no A–C link, original pair, witness or mailbox. Approve a public, display-only post through A with the reference publisher. Require its exact signed record in local reads and search at B and C. Replaying it must leave the change position and the single search result intact.
* Stop A. Search both surviving sites, edit through B, and withdraw through C. A fourth carrier with no neighbors must accept the same signed edit without having version one. Require a signed withdrawal on the surviving sites.
* Reopen A's original files without subscribing to B. Compare raw HTTP with a fresh `connectPortable` session and the same `createPortableReader` that saw the withdrawal. Restore the subscription on another existing-only restart. Require convergence, absence from search even for a newcomer, and refusal of stale writes.
* Check altered text, an unauthorized signature, two owners with the same ID, a same-version fork and its signed resolution. Require conflict evidence across hops. A withdrawal arriving first must prevent later resurrection, even by a higher publication version. A short-lived publication must disappear and stay expired after reopening the store.
* Keep the old standalone and paired domains separate. Reissue approved text under a fresh ID and signature. Require the exact original in standalone search, and empty legacy mesh search and change lanes. Check all five portable routes refuse requests when disabled and reopen the same stores afterward. A hit carries no permission to contact anyone.

## Reading the report

One JSON object goes to stdout. Require both exit code zero and `ok:true`. A failure names the last step and an anonymous category. A failed request establishes no deletion. The driver waits for propagation by reading local state. It never resubmits to obtain convergence.

| Field | What it measures |
| --- | --- |
| `passed`, `observations` | Completed cases and the number of matching direct and assistant read/search checks by expected state. |
| `staleHits` | On isolated A, raw and fresh readers each see one local hit. The informed reader shows zero. This illustrates the limit of an offline copy. |
| `httpOK`, `refusals` | Direct HTTP probes with a 200 JSON response, and expected refusals checked against both status and error code. |
| `neighbors`, `assistant` | Outbound Node HTTP attempts, including reconnects. Passive diagnostics distinguish neighbor card requests, ordinary change pages and requests for a long wait. The assistant counters exclude direct probes. Pair reads, mail and other unexpected traffic fail the run. |
| `ms` | Upper bounds from the start of each approved action to verified read and search at the destination, including 100 ms polling intervals. Recovery starts before A restarts with B configured. Total includes setup, expiry and cleanup. |

Direct HTTP probes allow 2.5 seconds each. A specific earlier state may persist for up to 15 seconds during catch-up. The overall cancellation timer is 90 seconds, with up to eight seconds per child for cleanup. These budgets leave product deadlines unchanged. After uncertain publication outside this drill, check the exact saved signature at the selected site. Only retry the identical signed record under the existing approval. Never infer success from silence.

This small functional check uses at most four service processes and a handful of posts. At the planning scale of 100,000 monthly and 20,000 daily users each full copy must budget for 110,000 active posts, 2,000 additions per day and retained evidence. Watch per-link lag, admission failures and storage before adding neighbors. The check makes no throughput, global freshness, clock rollback, cross-host or deployment claim. Stop on an unexpected refusal or timeout. Processes and their temporary files are cleaned up on exit. Rerun with fresh stores after fixing a failure. Keep the caller's staged packages separate.
