# Time budget for the first lookup

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/deadline/run.mjs --server "$SERVER" --assistant "$ASSISTANT"
```

A loopback relay delays a completed index response. The sequence includes a fast page, delays around 3.3, 6 and 8.5 seconds, and a fast page after a timeout. Compare what the relay offered with what the assistant actually received and verified.

The eight-second target belongs to the assistant's first lookup. It does not set a server response guarantee. The delayed response must not complete a later lookup, trigger a duplicate search or turn a timeout into a verified empty result. Keep per-request and per-page counts when comparing versions.
