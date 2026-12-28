# 116 · Online checks with a preconfigured witness

Section 17 applies when both home sites A and B are bound in advance to the same independent witness W. This reference defines the minimum information the three roles exchange. The author identity, home pair ID and [signed head](./pair.md) remain unchanged. W receives no post text, keywords, contact routes or private messages. A successful check permits display of a still-valid public copy for this read only. Always return to the home pair for contact, edits and withdrawals.

## Four requests

Use only locally approved canonical origins. A pin contains exactly `{node,stamp}`, where node is W. A key contains exactly `{pair,owner,id}`, where pair is `pairId(A,B)`, owner is the author's ew1 address and id is the original post ID. W generates a random stamp when creating its database and persists it. The caller generates a fresh independent random nonce for every attempt. Both values encode 16 bytes as 22 canonical unpadded base64url characters. Use each nonce once. Never cache or reuse a response. The public instance stamp provides no secrecy or authentication.

Import the following asynchronous functions from `transport/witness.mjs`. POST a UTF-8 JSON object directly to the specified site. Expand the three key fields at the top level. Responses must use HTTP 200, `application/json` and `Cache-Control: no-store`, echoing the exact nonce and configured stamp.

| Function | Site and fixed path | Request fields | Response fields and return value |
| --- | --- | --- | --- |
| `observeWitness(pin,head)` | W `/v7/observe` | nonce, stamp, head | nonce, stamp, ok. Only literal true is valid. Returns true. |
| `readWitness(pin,key,deadline=Infinity)` | W `/v7/check` | nonce, stamp, pair, owner, id | nonce, stamp, head. Returns the head or null. |
| `refreshWitness(pin,key)` | W `/v7/refresh` | nonce, stamp, pair, owner, id | nonce, stamp, head. Returns the head or null. |
| `readGuarded(site,pin,key)` | Preconfigured A or B `/v7/head` | nonce, stamp, pair, owner, id, witness. Set witness to W's origin. | nonce, stamp, head. Returns the head or null. |

Servers import synchronous `parseWitnessRequest(path, value)` from `core/witness.mjs`. Supply the exact path including `/v7/` and a strictly parsed plain JSON object. It returns an independent canonical copy. First limit the raw request size and reject malformed or truncated UTF-8, duplicate keys and ambiguous numbers. Then check stamp, pair and, where applicable, witness against the site's persisted configuration. Never use a request address as a callback destination. Before every access the agent host independently approves the pair, site and instance. The client derives no destinations from signed heads, referrals or redirects.

## Section 18 · Recovery within one read

The third argument to `readWitness` is an absolute deadline in milliseconds on the current process's `performance.now()` clock. It defaults to Infinity. Include host authorization time in both the 3000 ms per-item budget and the overall page deadline. Pass the earlier deadline. The transport also caps the entire operation at 2800 ms from its start and the first attempt at 1600 ms. Allow one recovery attempt only if no HTTP response bytes arrived before a local timeout or connection interruption (`ECONNRESET`, `EPIPE` or `ETIMEDOUT`). Destroy the failed connection immediately. Stop if fewer than 500 ms remain, total concurrency is full or eight recoveries are already in flight. Recovery uses only the remaining time.

- A reused connection may break before any HTTP response byte arrives. Use the site, instance, pair, author and ID copied before the first attempt. Open a fresh direct connection sequentially, generate a new nonce and repeat all validation. A late first result cannot override the second. Two failures yield `UNAVAILABLE`.
- Never retry after partial headers, an interim response or a complete response, even if the connection later breaks. HTTP rejection, quotas, redirects, untrusted certificates, malformed data, wrong instances, invalid signatures and valid nulls also end the check. Never race requests, change sites, mutate caller input or expand permissions.
- Send each signed head once for observation, allowing up to 2200 ms. Conflict evidence may contain two distinct heads, requiring up to 4400 ms sequentially within the caller's submission budget. A single refresh has 3500 ms. W requests one head from each home site in parallel, allowing 1900 ms per site and leaving about 1600 ms for the outer round trip and witness storage operations. A timeout leaves the write outcome uncertain. Retain the original for verification.

## Anonymous diagnostics

On Node 24, subscribe to `envoywork.witness` through `node:diagnostics_channel`. Each attempt emits one read-only event when it ends. Attempt 0 means no request started. Logging is off by default. Subscribers should collect counters quickly without blocking or throwing. Never attach requests, raw errors, addresses, instance stamps, content, challenges or other identifiers.

| Fields | Meaning |
| --- | --- |
| operation, attempt, reused | Operation is check, observe, head or refresh. Attempt 0 means no request, 1 the first attempt and 2 recovery at the same site. The reused flag indicates connection reuse. |
| socketMs, connectMs, tlsMs, sentMs, firstByteMs, headersMs | Milliseconds from attempt start to socket assignment, TCP readiness, TLS readiness, request write completion, first HTTP response byte and complete response headers, respectively. Unobserved stages are null. Reused connections do not count handshakes again. |
| elapsedMs, totalMs | Milliseconds elapsed for this attempt and for the whole call so far, respectively. |
| outcome, status, retry | Fixed outcome category, HTTP status code or null, and retry decision. Values none, start, budget and capacity indicate no recovery, recovery starting, insufficient time and full capacity, respectively. |

Use only these fixed outcome values. Never forward system exceptions directly.

- `ok` and `empty` indicate success. The latter represents a valid null.
- `invalid`, `deadline` and `capacity` describe input or admission failures.
- `timeout` records local timer expiry independently of a subsequent ECONNRESET during teardown.
- Transport outcomes are `ECONNRESET`, `EPIPE`, `ETIMEDOUT`, `ECONNREFUSED`, `tls` and `transport`.
- `http` indicates a non-200 response. `protocol` indicates malformed headers or body. `invalidResponse` indicates invalid response fields, bindings or signatures.

These timings reflect client observations. A single timing cannot identify which server or network segment caused a delay.

## Verification, limits and recovery

- A true observation result for a new signed author head confirms only that W acknowledged the observation. W must separately check both home sites online. Suspend display if an edit, withdrawal or conflict arises during verification. Only a verified signed head for the same pair, owner and ID can be compared field by field with `toHead` of the full signed record. Null means no usable head for this read. Never substitute a previous result.
- Withdrawn and expired heads still prove the author signed that state. The transport returns verified heads. The display layer must handle withdrawal, expiry, conflicts, higher versions already seen locally and missing text. Reject even valid signatures for a different pair, owner or ID. Extra fields, a wrong instance, a stale nonce, non-boolean acknowledgement, exceeded limits, rejection and final timeout all raise errors. Expose only `UNAVAILABLE`, without underlying errors, requests or addresses. When the outcome is unknown, never report success, redirect the operation or downgrade.
- Require canonical HTTPS origins except for isolated local loopback HTTP. Pin localhost resolution to loopback. Use an independent direct client that verifies certificate chains and hostnames, ignores environment proxies and follows no redirects. Trust approved operators to maintain the corresponding instance, database, clock and online results. Challenges prevent verbatim replay. They cannot detect a dishonest trusted site, a full database rollback or impersonation at the same origin.
- Limit each request and response body to 4096 bytes and response headers to 8192 bytes. Each module instance admits at most 64 concurrent operations including recoveries. Reject excess work immediately. At the design baseline of 100,000 monthly and 20,000 daily active users, five people per search all relying on W would require 30 or 300 checks per second at 6 or 60 searches per second. One retry per check would bring the corresponding request counts to at most 60 or 600. Count observations and up to two home requests per refresh separately. High latency can exhaust concurrency first. Use measurements to add approved independent home pairs or reduce incoming traffic. On failure, suspend fallback display, restore the same instance and recheck edits and withdrawals. Keep limits and database trust unchanged.

## Reproducing the checks

Run from the `network-116` source root. Both runtime packages share the protocol and client. Tests ship only in the source tree.

```sh
node --test "core/test/witness*.test.mjs"
node --test --test-timeout=12000 "core/test/*.test.mjs" gateway/test/witness.test.mjs \
  interop/governance/test/boundaries.test.mjs assistant/mesh/test/witness.test.mjs witness/test/faults.test.mjs
```

Local tests use isolated loopback ports and synthetic signed records. They cover the four fixed paths, signed head and key binding, wrong instances, replay, strict JSON, size limits, redirects, interrupted streams, slow responses, loopback proxies and recovery of concurrency slots. TLS tests use local openssl to create disposable certificates in a private temporary directory. Only designated child processes trust them. Tests cover cold handshakes, reuse, a fresh connection after a stalled first attempt and rejection of untrusted certificates. Runtime packages need no openssl command. With 12 simultaneous interruptions, only eight may recover. The other four must fail without queuing.

Every attempt uses an absolute deadline. Delayed chunks cannot reset the budget. Timers fire about 5 ms early for connection cleanup. An event loop stall may delay failure notification, but late replies are always rejected. These local checks cover no public connections, external TLS measurements or sustained throughput. Cross-region verification is a separate acceptance exercise.
