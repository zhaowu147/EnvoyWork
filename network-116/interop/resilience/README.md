# Partitions and restart

From `network-116/`, run the local exercise with Node.js 24.

```sh
node interop/resilience/run.mjs
```

The driver starts isolated nodes and assistant hosts, interrupts selected paths and reopens the same temporary stores. Verify continuity after restart and distinguish an unavailable origin from a confirmed withdrawal. The output contains aggregate fields. A timeout or failed assertion makes the run fail.

A separate [read reservation check](test/README.md) examines competition between batch reads and confirmation of a new post.
