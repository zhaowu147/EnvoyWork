# Read capacity after publication

```sh
node --test interop/resilience/test/reserve.test.mjs
```

Run from `network-116/`. The paired-site exercise places a fixed sequence of batch reads between a synthetic publication and its first single-record verification. It compares behavior with and without reserved single-read capacity.

The test controls the local monotonic clock and request order while using the normal signatures, gateway and quotas. Inspect the number of submissions independently from read success. Failure to read a receipt does not authorize another publication.
