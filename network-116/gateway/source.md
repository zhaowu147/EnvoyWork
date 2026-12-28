# Mailbox sources and quotas

The optional wiring in section 14 of 116 affects only mailbox operations over HTTP and MCP. Both use `createMail(mailbox, {proxySocket = false} = {})`. Signed objects, receipts and external interfaces stay unchanged.

| Entry | Source | Failure handling |
| --- | --- | --- |
| Default loopback TCP | Actual peer IP | Ignore all claimed sources, even duplicate internal headers. Reject a missing peer address. |
| Explicit proxy | Exactly one `X-EnvoyWork-Source` on a local filesystem Unix socket | A listener mismatch yields UNAVAILABLE. Missing, duplicate, list-valued or invalid IP headers and accompanying forwarding headers yield INVALID_INPUT. |

The server normalizes IPv6 and counts IPv4-mapped addresses against the original IPv4. Only bare IPs qualify. Reject hostnames, ports, zone identifiers and brackets. The HTTP parser handles optional surrounding whitespace. Only the in-memory mailbox quota calculation receives the normalized value. Keep it out of signatures, databases, logs and metrics.

The proxy must observe the peer directly, strip all external forwarding fields and internal source headers and write one source. Give each instance a dedicated directory (0750) writable only by the service user and a socket (0660). Admit only trusted proxies to the service group. Use 0700 for the data directory and 0600 for databases. Any process that can write to the socket can assert a source. If these conditions cannot hold, disable proxy mode and restart with the original TCP configuration.

## Examples and limits

- A source shares each operation's site quota across HTTP and MCP. Delivery 240 within a minute can proceed. Delivery 241 returns CAPACITY. Another source retains its delivery budget and the first can still pull and acknowledge. Repeating a delivery also counts.
- Changing TCP headers never changes the quota. Reject two identical source headers, a forwarding chain or a missing source at the proxy backend. Reject TCP requests in explicit proxy mode without falling back to a header or shared default source.
- Track up to 4,096 sources per operation per minute. Existing node rates, concurrency and [mailbox limits](../mailbox/README.md) still apply. At 20,000 daily users and 5 letters each per day, each site averages about 1.16 deliveries/s or 11.6/s at tenfold load. A shared proxy source allows only about 4/s at 240/min. Users sharing an egress still share quota after separation. These figures do not measure site throughput. Preserve pull and cleanup capacity under overload. Senders check the original packet's status.

## Local verification

Run with Node 24 from the development tree at `network-116/`.

```sh
node --test gateway/test/source.test.mjs gateway/test/mail.test.mjs mailbox/test/*.test.mjs
```

A temporary Node proxy shared a real Unix socket between IPv4 and IPv6 loopback listeners. The backend used separate temporary directory and mailbox databases. Wall time stayed in one accounting minute while gateway quotas refilled with real elapsed time. The first source repeated one synthetic delivery 240 times over HTTP and MCP and verified every receipt. Concurrent checks then covered rejection of another delivery, delivery from a second source, retrieval by the first and public search. Concurrent acknowledgment and search followed retrieval. The test verified the public record signature and final pickup state.

This small concurrency and isolation check covered one gateway. Only one packet was stored. It cannot establish capacity for 240 new letters. Native nginx, systemd, cross-group permissions, external networks and real correspondence were outside the test.
