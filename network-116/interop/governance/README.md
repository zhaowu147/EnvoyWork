# Cross-version lookup and recovery

This comparison requires the original phase 6 release artifacts. They are outside this source distribution. The [release loader](releases.mjs) names the expected files and checks their digests. Supplying freshly built files under those names would invalidate the comparison.

When those exact archives are available, run the following from `network-116/`.

```sh
node interop/governance/run.mjs --baseline
node interop/governance/run.mjs
```

The baseline exercises the older release. The mixed run checks how client and server revisions handle lookup, grouped people queries and recovery. It uses isolated loopback sites and synthetic records. For the normal source suite, see the [project instructions](../../../README.md#verify-the-source).
