# Mailbox cycles

```sh
node interop/lifetime/cycles.mjs
```

Run from `network-116/`. The exercise reuses one temporary mailbox across simulated time windows. It generates new identities and synthetic encrypted envelopes with a 4 KiB payload. The normal implementation verifies the control operations and acknowledgments.

Check retained storage, expiry and recovery over the whole sequence. Keep simulated calendar time separate from actual elapsed time. The [lifetime procedure](README.md) covers the earlier fixed sample.
