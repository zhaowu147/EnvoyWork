# G6 · Witness state feed

The section 19 feed lets trusted operators check changes within one original pair. Each subscriber pins `{node,pair,stamp,key}` in its configuration. Use the witness W's canonical origin for `node`, `pairId(A,B)` for `pair`, the 16-byte instance identifier created with W's database for `stamp`, and the ew1 address of W's dedicated Ed25519 public key for `key`. Never fill in missing trust settings from a response. G6 grants no authority to display individual posts offline, edit or withdraw posts, initiate contact or collect mail.

## Interfaces

The functions in `core/feed.mjs` are synchronous. Except for the private key, inputs must be plain JSON data with exactly the specified fields. Successful calls return fresh values without modifying the inputs.

| Call | Contract |
| --- | --- |
| `feedKey(privateKey)` | Return the ew1 address for a Node Ed25519 private `KeyObject`. The CLI loads and converts a dedicated PKCS8 PEM file. The core never reads files. |
| `feedItem(seq,kind,head)` | Take a positive safe integer sequence number, a state and the author's complete signed head. Run `verifyHead` under the [pair rules](./pair.md) before returning a minimal item. Only `withdrawn` requires a withdrawal head. All other states require a publication head, and `expired` requires an original expiry. |
| `parseFeedRequest(value)` | Require exactly `{pair,stamp,nonce,mode,after,base}`. Return the canonical request without adding defaults. Reject malformed input with `INVALID_INPUT`. The receiving service also checks the pair, instance and local subscription permission. |
| `signFeed(pin,privateKey,request,page,at)` | Supply the complete original challenge request, `page={base,tip,next,more,reset,items}` from one consistent view and the read time in Unix milliseconds. Return `{body,signature}` after validation. The private key must correspond to the pinned public key. |
| `verifyFeed(pin,request,signed,now=Date.now())` | Supply the entire request actually sent. Return only the verified `body` after checking the signature, lifetime and pagination. Reject invalid signatures, fields, keys or impossible pages with `INVALID_RECORD`. |

The asynchronous `readFeed(pin,{mode,after,base},deadline=Infinity)` in `transport/feed.mjs` accepts an absolute deadline in milliseconds on the current process's `performance.now()` clock. Each call generates a fresh nonce, sends one `POST /v8/feed` to the configured W and returns only the body verified by `verifyFeed` for that request. Callers cannot supply a nonce, substitute a site or use the returned body as a signed envelope for later verification.

Invalid input yields `INVALID_INPUT`. The local concurrency limit and HTTP 429 yield `CAPACITY`. HTTP 409 yields `CONFLICT`. Other transport errors, timeouts and verification failures yield `UNAVAILABLE`. Errors disclose no input or site details.

## Signing and disclosure

Encode each 16-byte `stamp` and `nonce` as canonical unpadded base64url. Use the same encoding for all 32-byte SHA-256 digests. The `token` is the digest of the compact UTF-8 JSON array `[pair,owner,id]`. Anyone who knows a public post can link it to its token. Tokens provide no anonymity.

Only `confirmed` items retain a `fingerprint` and the original head's `expiresAt`. Hash the UTF-8 bytes of the head's signature string directly, without quotes or base64url decoding. The original signed expiry is a positive integer in milliseconds or `null`. For `pending`, `conflict`, `expired` and `withdrawn`, both fields are `null`. A historical confirmation may already have expired. Always check the original expiry independently.

Sign the concatenation of ASCII `envoywork.discovery.116.feed`, one LF byte (`0A`) and compact UTF-8 JSON for `body` directly with Ed25519. Omit the BOM, trailing newline and any additional digest. Only the outer envelope contains `signature`, the canonical unpadded base64url encoding of the 64-byte signature. Sort object keys recursively in ascending ASCII order and preserve array order. Encode strings with `JSON.stringify`, leaving forward slashes unescaped. Use safe integers only. Write zero as `0` and reject fractions, exponents, negative zero and redundant leading zeros.

All fields below are mandatory. No others are allowed.

- The body key order is `after, at, base, items, key, mode, more, next, node, nonce, pair, reset, stamp, tip, until, v`. Require `v=8`, `until=at+30000`, `at<=now+2000` and `now<until`.
- The item key order is `expiresAt, fingerprint, kind, seq, token`. The signature covers the identity, complete page and request context. On the first snapshot request, `base=0` asks W to assign the baseline. The response sets `base` to that page's `tip`. Later pages must use the requested baseline. Every mode must echo the exact requested `after`.

## Pagination and rejection cases

Sequence numbers and cursors are nonnegative safe integers. Events start at 1.

- **Delta.** Both request and response use `base=0`. With `after=10` and `tip=43`, return exactly 32 items numbered 11 through 42, with `next=42` and `more=true`. At `after=tip`, sign an empty page with `next=after`. Reject short pages, gaps, reversed order, `after>tip` and false claims of completion. A token may occur across multiple changes until withdrawal. No further change to that token is allowed after withdrawal.
- **Snapshot.** Start with `after=base=0`. Continue only with `0<after<base`. Return current items for distinct tokens in increasing sequence order within `after<seq<=base`. Gaps are allowed. If `more=true`, return exactly 32 items and set `next` to the last sequence, strictly below `base`. On completion set `next=base`. If `tip` still equals a nonzero baseline, the last item must be the change at that baseline. If `tip` advanced, later changes may have moved the original items out of range. The last page may then be empty. Continue with deltas from the baseline.
- **Reset.** W retains 65,536 changes. Set `reset=true` exactly when the delta cursor `after` or continuing snapshot baseline `base` trails `tip` by more than 65,536. Return empty `items`, `next=after` and `more=false`. Never report a reset as caught up. The subscriber tracks progress across pages, prevents rollback, persists blocking evidence and handles rebuilds. An initial snapshot, incomplete catch-up or unverified page must never erase existing evidence. Signatures cannot detect deliberate omissions or a full database rollback by a trusted operator.
- **Request binding.** Reject a different challenge, origin, instance, pair, public key, mode, starting cursor or baseline even if separately signed. Reject replay, expiry, duplicate or extra fields, noncanonical numbers, invalid states and altered bodies or signatures. Check duplicate keys and number spelling during decoding because parsed objects cannot recover them.

## Transport, capacity and recovery

Connect directly to preapproved canonical HTTPS origins and verify both the certificate and host name. Allow HTTP only on loopback. Require HTTP 200, `application/json` and `Cache-Control: no-store`. Limit requests to 4,096 body bytes, responses to 8,192 header bytes and 65,536 body bytes, and pages to 32 items. Each module allows eight concurrent reads. Each call has at most 5,000 ms or the earlier caller deadline. Disable automatic retries, redirects, environment proxies and response caching. No subscription means no additional requests.

At the design baseline of 100,000 monthly users, 20,000 daily users and 110,000 public profiles, eight subscribers checking an idle feed every ten seconds generate about 0.8 requests per second in total. Initial catch-up requires at least 3,438 pages per subscriber, plus concurrent changes and rebuilds. Each page costs one W signature and one subscriber verification. The server separately limits subscriptions to 40 requests per second and eight concurrent requests. Throttle subscriptions first to preserve withdrawal capacity.

On failure, stop reporting that the subscriber is caught up and preserve its cursor. Wait for the subscriber's backoff period and request the page with a new challenge. Disabling the feed must preserve witness write protection and live verification.

## Local verification

Run these commands with Node 24 from the `network-116` source directory. The first covers this module. The second adds witness storage, service and subscriber tests plus package isolation. Loopback TLS tests use local OpenSSL to generate a disposable certificate in a private temporary directory. Only an isolated child process adds it to its trust settings. Runtime modules use only Node built-ins.

```sh
node --test --test-timeout=20000 'core/test/feed*.test.mjs'
node --test --test-timeout=20000 'core/test/feed*.test.mjs' 'witness/test/feed*.test.mjs' 'sync/test/feed*.test.mjs' interop/governance/test/boundaries.test.mjs
```

A valid full page allows continuation. Reject independently signed invalid pages, old challenges at the same cursor, duplicate fields and oversized responses. While eight reads remain active, reject a ninth locally. Restore capacity as reads finish. Send no HTTP request if the certificate is untrusted or the host name is wrong. Even with proxy environment variables set, connect directly to the pinned site. Loopback results establish neither public availability nor capacity under real load.
