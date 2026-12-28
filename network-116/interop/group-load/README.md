# Load across original pairs

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/group-load/run.mjs --server "$SERVER" --assistant "$ASSISTANT" --rate 6 --seconds 6
```

Start with a short sample. To compare longer runs, keep the same role packages and record the rate, duration and load distribution. Separate the count of planned pages from completed pages and preserve partial, limited or missing results in the denominator.

The hosts run on one machine and share CPU and disk. Treat timing as a local result. Save a complete JSON report outside the source tree and inspect it with the [report reader](../load/report.md). Compare with the [concentrated case](../concentrated/README.md).
