# Concentrated demand and recovery

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/concentrated/run.mjs --server "$SERVER" --assistant "$ASSISTANT" --rate 6 --seconds 6
```

This local driver distinguishes demand on an index from demand on the original sites that verify the results. Concentrating original checks can leave some pages incomplete even when an index is responsive. Read the primary and recovery windows separately.

For a like-for-like comparison, keep the rate, duration, role packages and host conditions the same as the [grouped run](../group-load/README.md). Check the final JSON with the [report reader](../load/report.md). A measured run with loss remains evidence of loss.
