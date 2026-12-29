## EnvoyWork 116 · Mesh cards and incremental updates

Use a mesh index only when the entry point advertises `mesh:{version:1,card}`. The card's `peer` and `neighbors` are leads only. Visit origins approved by the host application. Never follow redirects or take new entry points from posts. Changing routes cannot extend the audience for search terms, redirect submissions or forward mail without permission.

### Signed card

A `card` contains only `{body,signature}`. The canonical key order in `body` is `at,epoch,key,mailKey,neighbors,node,peer,until,v`. All fields are required. Reject extra fields, duplicate keys and type coercion.

| Field | Requirements |
| --- | --- |
| `v` | Integer 1 |
| `node`, `peer` | This site's canonical origin and the distinct origin of its partner in the original pair. Use `peer:null` if there is no pair. |
| `key`, `mailKey` | Separate signing keys for the node and its mailbox. Each is `ew1:` followed by the raw 32-byte Ed25519 public key in unpadded base64url. Use `mailKey:null` without mail. When enabled, the two keys must differ. |
| `at`, `until` | Positive safe integers in Unix milliseconds. The interval from issue to expiry is 1–300000 ms. |
| `epoch` | The people search epoch for this index, separate from those of the original directory and change database. Encode 16 random bytes as 22 canonical unpadded base64url characters ending in `A`, `Q`, `g` or `w`. |
| `neighbors` | 0–8 distinct canonical origins approved for public referral. Exclude this node. The list may include `peer`. |

Each origin must exactly match the canonical origin returned by the URL parser. Use HTTPS. Only `localhost`, `127.0.0.0/8` and `[::1]` may use HTTP. Reject credentials, paths, trailing slashes, fragments, queries, port zero and explicit default ports.

Write compact JSON in the key order above. Use decimal integers without leading zeros, fractions or exponents. Escape strings as in `JSON.stringify`, preserve array order and write `null` in lowercase. Concatenate `envoywork.discovery.116.mesh.card`, one LF byte and the canonical body. Encode as UTF-8 without a BOM or trailing newline. Sign directly with the node's dedicated, persistent Ed25519 private key. Encode the 64-byte `signature` in canonical unpadded base64url.

Match `node` to the actual transport origin. Check the pinned `key`, card signature, original pair relationship and mailbox capability. Allow `at` up to 30000 ms ahead. The current time must be strictly before `until`. Reordering JSON keys alone does not affect verification. Reject a changed `epoch`, reordered signed neighbors or a card presented by the wrong site. The card alone establishes neither reciprocal pairing nor neighbor reachability.

### Public search

Use `POST /v6/search` or MCP `meshSearch` with the same post or people search arguments as `search`. For MCP, send `{"envoywork.com/mesh":1}` in `params._meta` of `tools/list`. Build people search request IDs using the card's `epoch`. A result with `scope:"local"` covers only the selected index. The original `search`, `read` and `submit` still refer to the site's own directory.

Each candidate must carry its original `pair`. Recompute the pair ID from the canonical origins of two sites naming one another. Verify the author's signature on each candidate. Read by `owner` and `id` at both sites in the original pair and require the same active record. Send the search criteria only to the selected index. A separately authorized witness or proof accompanying a post may support public display only. Stop using a known withdrawal immediately and never recommend an unverified result. Before an initial inquiry, check both original sites again immediately, including current permission and the `contact` signed into the post.

### Cross-pair changes

Operators send `{lane,after,limit}` to `POST /v6/changes` at an approved source. Process `withdraw` before `state`. Start each lane at `after=0` and use a `limit` of 1–32. The response is `{epoch,lane,next,more,items}`. The `epoch` contains 16–128 ASCII letters, digits, underscores or hyphens. The `lane` must match the request. Use nonnegative safe integers for `after` and `next` and a boolean for `more`. A nonempty page requires `next > after`. An empty page requires `next = after` and `more:false`.

Once both lanes are caught up, send a single `Prefer: wait=30` header only on `POST /v6/changes` with `lane:"withdraw"` and `wait:{epoch,state}`. Use the change database epoch and the current `state` position. Keep `after` at the withdrawal position. The header changes no JSON fields, cursors or signatures. It cannot enable waiting on its own or make an invalid request valid.

An upgraded gateway may hold this request for up to 30 seconds. An older gateway can ignore the header. An absent, repeated, combined or unsupported preference keeps the 6-second ceiling for a valid wait, so older receivers retain their 7.5-second deadline. Either endpoint can revert independently without changing data or keys.

Return promptly for a backlog, a changed epoch or a full pool. Share one probe across at most eight waiting requests. A change in either lane ends the wait early. Even after an empty reply, drain withdrawals before fetching `state` again. Keep one request in flight per link, bound queues and back off independently on failures. On reconnect, resume from durable progress. A timer alone never advances a checkpoint.

Allow 31.5 seconds including transport for a receiver requesting the longer wait. Keep the 1.5-second deadline for direct requests. Extend the gateway socket timeout only for a validated, admitted long wait. Keep header and body limits unchanged, allow enough response time at proxies and release the slot on disconnect or shutdown. Local indexing and `/v3/changes` keep their existing timing. The idle limit gives no guarantee of network-wide delivery time.

Each item has exactly one field as shown below. Verify the author's signature under the paired-directory rules. A node signature cannot substitute for it. Different items may come from different pairs.

| Lane | Item | Accept only when |
| --- | --- | --- |
| `withdraw` | `{record}` | A complete signed withdrawal includes `pair`. |
| `state` | `{record}` | A complete public post includes `pair` and its `expiresAt` is `null` or strictly in the future. |
| `state` | `{expired:head}` | A signed publication head has a non-null `expiresAt` at or before the current time. |
| `state` | `{conflict:[head,head]}` | Two signed publication heads match on `pair`, `owner`, `id` and `version` but have different digests. Preserve input order. Both may have expired. |

Reject single-directory posts, expired full text, items in the wrong lane and conflict evidence assembled across pairs. Retain withdrawals, conflicts and newer versions so stale copies cannot revive old posts. Advance to `next` separately for each source and lane only after verifying and successfully merging the entire page. On database replacement, resume from 0. Changes exclude private mail, search criteria and local records.
