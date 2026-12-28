# Storage lifetime and recovery

From `network-116/` run the local storage exercise.

```sh
node interop/lifetime/run.mjs
```

The driver creates private temporary directory and mailbox stores. A simulated clock advances deadlines inside the test process. Elapsed measurements use a monotonic clock. No credentials or user data are needed.

Review the aggregate counts for the fixed sample. A successful run exercises the configured limits and recovery path. It does not forecast disk consumption for a different population or message size. For repeated mailbox windows, see [cycles](cycles.md).
