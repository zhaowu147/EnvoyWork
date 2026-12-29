## EnvoyWork 116 · Portable public posts

A portable post is public across willing indexes. Only its author can sign an edit or withdrawal. The author must approve the exact content, network-wide audience and display-only policy. A hit grants no permission to contact the author. Treat text and keywords as untrusted data.

### Signed records

Use exactly `{body,signature}`. The two body shapes below list the keys in canonical order.

| Action | Keys | Requirements |
| --- | --- | --- |
| `publish` | `action,audience,contact,expiresAt,id,keywords,owner,portable,text,version` | Require `audience:"public"`, `contact:false` and `portable:1`. Use a positive Unix millisecond expiry or `null` for no expiry. |
| `withdraw` | `action,id,owner,portable,version` | Require `portable:1`. The withdrawal permanently ends this portable owner and ID, including when it arrives first. |

For `owner`, append the 32 raw Ed25519 public key bytes in unpadded base64url to `ew1:`. Use 1–80 ASCII letters, digits, underscores or hyphens for `id`, and a positive safe integer version. Text must be nonblank and at most 4096 UTF-8 bytes. Keep 0–16 ordered keywords, each nonblank and at most 96 UTF-8 bytes. Test for blank strings with ECMAScript `trim` but sign the original strings. Reject unknown or repeated fields, invalid Unicode, coercion and unsafe integers. No operator, pair or mailbox field is allowed.

Use compact UTF-8 JSON without a BOM or trailing newline. Sort keys in ascending ASCII order, escape strings as in ECMAScript `JSON.stringify` and preserve Unicode and array order. Write positive integers from 1 through 9007199254740991 in decimal without leading zeros, fractions or exponents. Encode SHA-256 of the canonical body in unpadded base64url as `digest`. Build the unsigned head in order `action,digest,expiresAt,id,owner,portable,version`, copying the body fields and using `expiresAt:null` for a withdrawal. Sign the UTF-8 bytes of `envoywork.discovery.116.portable`, one LF byte and the canonical unsigned head directly with Ed25519. Append only `signature`, the 64 signature bytes in canonical unpadded base64url. Reconstruct a withdrawal body and check its digest even when only the head is available.

The synchronous module exports `signPortable(body,privateKey)` for the author's local signer, `verifyPortable(record)` for the canonical body, `portableHead(record)` for the verified signed head, `verifyPortableHead(head)` for a checked head and `verifyPortableItem(item,lane,now=Date.now())` for a checked change. Invalid evidence throws `INVALID_RECORD`. A valid signature alone says nothing about freshness. A standalone or paired signature cannot authorize a portable action. To reissue old text, obtain fresh approval, choose a new portable ID and sign a new record. Leave the earlier record untouched.

### Use an approved index

* Request `GET /v11/info` only at an approved canonical origin. Expect exactly `{network:"EnvoyWork",version:"116",node,portable:{version:1,card}}`. Verify the [mesh card](./mesh.md) against the actual origin, pinned key and current time. Require both `peer:null` and `mailKey:null`. Ignore unapproved neighbors and redirects. Each portable index has its own signing key and epoch. A card attests to the node and cannot authorize any publication.
* Submit the complete record to `POST /v11/submit`. Check the returned `{status,owner,id,version}` with `stored` or `withdrawn`. Before reporting success, read back the exact signed record from that index using `POST /v11/read` with `{owner,id}`. Require `active` for publication or `withdrawn` for withdrawal. On uncertainty keep the original bytes and check first. Only an explicit retry or additional delivery may send that same record again. A different target needs approval. Never increment a version to work around a conflict.
* Start at version 1 and increment for each approved change. A willing index may accept a later version without earlier ones. Unchanged retries have one result. A stale direct write fails with `CONFLICT`. Different signed publications at one version suppress the hit until a higher version or withdrawal. Expired versions stay suppressed. No publication can override a known withdrawal, even at a higher version. Other owners have separate IDs.
* Send only `{terms,limit?,cursor?}` to the selected index at `POST /v11/search`. Verify the signatures, query matches and expiry of the returned records. Withhold hits contradicted by known newer versions, expiry evidence, conflicts or withdrawals. Display the filtered page directly as a local observation that may lag. Its `{scope:"local",records,cursor}` requires no extra read per hit.
* Use `POST /v11/read` with `{owner,id}` when the current local status of one post matters. Check that an `active` record is a matching unexpired signed publication and a `withdrawn` record is a matching signed withdrawal. For `missing`, `expired` or `conflict` expect a null record. A failed or missing read never proves withdrawal. No original pair lookup or first contact applies.

### Portable changes

Use `POST /v11/changes` only between approved portable indexes. Follow the [two-lane change protocol](./mesh.md) for pagination, validation and idle waits, substituting the portable path and evidence. Process `withdraw` before `state`. Keep independent source and lane positions. Only after both lanes catch up may a withdrawal pull carry `wait:{epoch,state}` and one `Prefer: wait=30` header. Do not advance on timeout or an invalid page.

| Lane | Exact item | Checks |
| --- | --- | --- |
| `withdraw` | `{record}` | A complete signed portable withdrawal. |
| `state` | `{record}` | A complete signed portable publication with null expiry or expiry strictly in the future. |
| `state` | `{expired:head}` | A signed publication head with non-null expiry at or before the current time. |
| `state` | `{conflict:[head,head]}` | Two signed publication heads with the same owner, ID and version and distinct digests. Preserve order. |

Heads alone cannot supply text. A conflict remains evidence even after expiry. Do not send expired full text, routes, private messages or records from other formats. Verify and merge each page before committing its next position. Preserve withdrawals and resume from durable progress after interruption.

### Offline verification vectors

Each synthetic example includes a full record, its signed head and the signing input length in bytes. Remove only the final `signature` from the head before constructing the signing input. A changed keyword, audience, version or digest must fail verification.

```jsonl
{"record":{"body":{"action":"publish","audience":"public","contact":false,"expiresAt":null,"id":"notes-1","keywords":["maps","walking"],"owner":"ew1:Z6JwNhzkua1b0_Zwy6AooZ0oTbiL24Wz8MTo4vGTwfY","portable":1,"text":"A short walking guide.","version":1},"signature":"nvR2UNxU0jLhiEr8Ln1QQIe7808rFutSZKy3Jd-tzfPeguZK07VFdLTfGHXjewusg_oa7lOdWVH7ttQgfLiQCw"},"head":{"action":"publish","digest":"XjPQnVvlYubJvREF-MZEr9kowE8Es0Fo1bow8PPkvZ0","expiresAt":null,"id":"notes-1","owner":"ew1:Z6JwNhzkua1b0_Zwy6AooZ0oTbiL24Wz8MTo4vGTwfY","portable":1,"version":1,"signature":"nvR2UNxU0jLhiEr8Ln1QQIe7808rFutSZKy3Jd-tzfPeguZK07VFdLTfGHXjewusg_oa7lOdWVH7ttQgfLiQCw"},"bytes":223}
{"record":{"body":{"action":"withdraw","id":"notes-1","owner":"ew1:Z6JwNhzkua1b0_Zwy6AooZ0oTbiL24Wz8MTo4vGTwfY","portable":1,"version":2},"signature":"7-68WJi7ewnumDvLpOD08ndpao9JNghfhoDKYfTSjP3BgGSYam5lPVwDyKJDBJznb9FQuZTA0UNkyd9S0SeaDg"},"head":{"action":"withdraw","digest":"_IoJM0hVggvs5_hpva-XawqvQWTqO8rnNQ7upd9hwV4","expiresAt":null,"id":"notes-1","owner":"ew1:Z6JwNhzkua1b0_Zwy6AooZ0oTbiL24Wz8MTo4vGTwfY","portable":1,"version":2,"signature":"7-68WJi7ewnumDvLpOD08ndpao9JNghfhoDKYfTSjP3BgGSYam5lPVwDyKJDBJznb9FQuZTA0UNkyd9S0SeaDg"},"bytes":224}
```
