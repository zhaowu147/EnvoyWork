# Interoperability checks

Run commands from `network-116/` with Node.js 24. The examples use local processes, fresh temporary stores and generated identities. Use a private temporary directory outside the checkout. Never point a test at a live service or an existing personal store.

## Build both roles

```sh
work="$(mktemp -d)"
SERVER="$work/server"
ASSISTANT="$work/assistant"
node ops/package.mjs pack "$work/server.tar"
node ops/package.mjs --assistant pack "$work/assistant.tar"
node ops/package.mjs verify "$work/server.tar"
node ops/package.mjs --assistant verify "$work/assistant.tar"
node ops/package.mjs stage "$work/server.tar" "$SERVER"
node ops/package.mjs --assistant stage "$work/assistant.tar" "$ASSISTANT"
```

The staging commands require fresh paths. Keep this shell open for the examples that use `$SERVER` and `$ASSISTANT`. The packer selects files from [two explicit allowlists](../ops/files.mjs). Keep the [license](../../LICENSE) with the archives when distributing them.

## Choose a check

| Question | Procedure |
| --- | --- |
| Can a reader find a new public post without receiving additional permissions? | [Discovery and consent](../ops/STAGE-TWO.md) |
| What happens when a pair loses connectivity? | [Partitions, restart and recovery](resilience/README.md) |
| Do withdrawals and proof updates reach the index? | [Feed](feed/README.md) and [display proofs](display/README.md) |
| How do different original pairs behave at one index? | [Multiple pairs](groups/README.md) |
| How does the assistant allocate its first lookup deadline? | [Deadline](deadline/README.md) |
| How does the distribution of demand affect verification? | [Mixed traffic](load/README.md), [grouped traffic](group-load/README.md) and [concentrated traffic](concentrated/README.md) |
| What did a load run actually complete? | [Read a report](load/report.md) |
| How do local stores age and recover? | [Lifetime](lifetime/README.md) |

Some older procedures compare exact historical archives. [Version mixing](governance/README.md), [the historical offline comparison](offline/README.md) and [the G2 baseline](load/baseline.md) document these dependencies. The current source suite does not require those archives. Never rename a current build to stand in for an older release.

## Independent Swift reader

On macOS with Swift 6 you can type-check the independent client and run its offline checks without contacting a site.

```sh
swiftc -swift-version 6 -warnings-as-errors -typecheck interop/check.swift
swift interop/check.swift --offline
```

For an HTTP check, start a new empty directory using the [quick start](../../README.md#run-a-directory-locally). Run `swift interop/check.swift --fresh "$URL"` from this source directory in another terminal, with `URL` set to that fresh directory's loopback URL. Stop the server after each scenario.

## Interpret results

A local success covers the exercised configuration. Keep the raw counts of verified, incomplete and missing results and report timeouts separately. Local timings do not establish internet latency, cross-host resilience or production capacity.
