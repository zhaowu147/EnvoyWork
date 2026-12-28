# One index and two original pairs

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/groups/run.mjs --server "$SERVER" --assistant "$ASSISTANT"
```

The local exercise publishes synthetic records through two independent pairs, then checks their visibility at a shared index. It follows each pair through loss and recovery. Inspect the evidence received by the reader as well as the records the reader chose to present.

A healthy pair must not provide authority for the other pair's records. A missing or conflicting original can limit coverage even if an index still has a cached result. See [multiple pairs](../../README.md#g8--verify-multiple-pairs-at-one-index) for configuration.
