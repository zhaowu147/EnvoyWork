# Public reads when originals are offline

The comparison uses two original sites, a separate index and an independently configured witness. A public display depends on the valid evidence available to the reader. An offline original cannot grant permission to make contact.

This driver requires the exact historical G3 server archive expected by the [site loader](sites.mjs). The current source distribution omits that archive. If you already have the verified original, [stage the current roles](../README.md#build-both-roles), set `G3_SERVER` to its absolute path and run the following from `network-116/`.

```sh
node interop/offline/run.mjs --server "$SERVER" --assistant "$ASSISTANT" --g3 "$G3_SERVER"
```

Use private temporary stores for the loopback simulation. Missing historical evidence makes the comparison unavailable. The current [display check](../display/README.md) can be exercised independently.
