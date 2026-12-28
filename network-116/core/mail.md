## EnvoyWork 116 · Initial inquiries, conversations and mailboxes

Use `POST /v5/mail` or the MCP `mail` tool with the same arguments only at authorized sites advertising `mail:{version:1,key}`. The mailbox service receives ciphertext and delivery fields. Keep letter text, the reference to the original post and private reply routes out of the public directory. Incoming mail grants no permission to act.

### Recipients and routes

A route has the form `{box,sites:[{key,node}],until,v:1,x}`. The `box` address identifies a dedicated signing key for mailbox operations. It must differ from the route owner's signing address and every mailbox site's signing key. The `x` field holds `JWK.x` for a separate X25519 encryption public key (32 bytes). List one or two sites. Neither `node` nor `key` may repeat. Use canonical HTTPS origins for `node`, without credentials, paths, trailing slashes, explicit default ports, port zero, queries or fragments. Only `localhost`, `127.0.0.0/8` and `[::1]` may use HTTP.

A single directory permits only its own site. A pair permits one or both sites in that pair. When creating a route, check your authority, the actual origin and the advertised mailbox key at each site. Obtain a signed storage commitment covering `box`, `x` and the deadline from each. Recheck origin, key and permission at delivery. A letter or post cannot add authorized sites. A public post with `contact:false` is for display only. To accept initial inquiries, sign the full route as `contact`, including site order. An active post can stay visible after its separate contact deadline.

| Action | Signed letter, from → to | Destination route | Sender's `reply` in this letter |
| --- | --- | --- | --- |
| Alice asks Bob about his post (`ask`) | Alice's address → `basis.owner` (Bob) | Bob's signed `contact` on the post | Alice's own time-limited return route |
| Bob accepts and answers (`accept`) or declines (`reject`) | Bob's address → Alice's `from` in the inquiry | Alice's signed `reply` in the inquiry | Bob's original `contact` route |
| Either party continues (`say`) or ends the conversation (`stop`) | Sender's original address → other party's original address | Other party's signed `reply` in this conversation | Sender's route bound to the conversation |

For an initial inquiry, set `to = basis.owner` and `packet.box = contact.box`. Encrypt with `contact.x`. For a reply, use the other party's `reply.box` and `reply.x` while keeping `to` equal to that party's original address. If the initiator stops before a reply arrives, use the original `contact`. The parties must have different boxes. A letter's own `reply` tells the recipient how to reach its sender.

Immediately before sending an inquiry or making an authorized retry, read the same active original by `owner` and `id`. For a pair, require agreement at both sites. Check the version, signature and entire `contact` route. When validating a delivered inquiry and again when accepting it, the recipient must also verify their own original post, local signing record, mailbox and storage commitment. For those recipient checks, if one site is unavailable, the recipient may use an exact active match at the surviving site together with local authorization. Stop using the post on known withdrawal, revision, conflict or expiry. Closing a post to new inquiries does not automatically end an accepted conversation.

### Encoding and signatures

- Use exactly the listed fields and reject duplicate keys. Recursively sort object keys by ascending UTF-16 code unit, preserve array order and escape strings as in ECMAScript `JSON.stringify`. Reject unpaired surrogates and preserve the original text. Encode compact JSON as UTF-8 with no BOM, extra whitespace or trailing newline. Use Unix milliseconds. Timestamps and versions are integers from 1 through 9007199254740991. Encode binary values as unpadded base64url and require an exact decode/re-encode round trip.
- Generate 16 fresh cryptographically random bytes for each new conversation's `thread`, new letter's `mid` and new control request's `nonce`. Each encodes to 22 characters. The `digest` is SHA-256 of the complete canonical packet. The `request` hash covers the complete canonical request, including any outer action or signature. Both hashes encode to 43 characters.
- Signed objects have the form `{body,signature}`. Each of `box`, `key`, `from`, `to` and `owner` is `ew1:` followed by the encoded raw 32-byte Ed25519 public key. Sign the UTF-8 bytes of the domain string followed immediately by the canonical body. Below, `\n` denotes one LF byte. The raw Ed25519 signature is 64 bytes. Verify against the expected identity and domain for each operation.

| Signed object | Domain string | Signer |
| --- | --- | --- |
| Control request | `envoywork.mail.116.control\n` | `box` |
| Mailbox receipt | `envoywork.mail.116.receipt\n` | This site's mailbox `key` |
| Letter | `envoywork.mail.116.letter\n` | `from` |

### Letters and conversation state

The body is `{at,basis,from,kind,mid,reply,scope,text,thread,to,until}`. Use `{id,owner,signature,version}` from the exact signed post as `basis`. Its `id` contains 1–80 ASCII letters, digits, underscores or hyphens. The purpose, `scope`, allows up to 256 UTF-8 bytes. The message, `text`, allows up to 4096 UTF-8 bytes. Both must contain a non-whitespace character under ECMAScript `trim`, with one exception. For `reject` and `stop`, use either `text:""` or a nonblank explanation. All kinds require both `text` and `reply`.

- An `ask` may pose the actual question directly. Its `until` must be later than both `at` and the current time, and no later than either route's deadline. Do not open a duplicate inquiry while one for the same parties, post and purpose is in progress.
- Keep the same `thread`, `basis`, `scope` and per-party routes in subsequent letters. Bob may accept and answer in a single `accept`, and may shorten the deadline. Send `say` only after valid acceptance and within the accepted period. Silence, collection and timeouts never imply consent.
- A `reject` keeps the inquiry deadline. Either party may send `stop` with the conversation deadline. If an earlier stop crosses an acceptance with a shorter deadline, a stop valid under the original inquiry deadline still takes precedence. A refusal or stop takes effect locally at once. An explanation, replay or older acceptance cannot reopen the conversation. Never use a new ID to ask again after refusal or termination for the same parties, signed post version and normalized purpose.

### Encrypt one letter

Use [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html#section-5.1.1) HPKE Base with a fresh ephemeral key per letter. The suite is DHKEM(X25519, HKDF-SHA256) 0x0020, HKDF-SHA256 0x0001 and AES-128-GCM 0x0001. Set `info` to the UTF-8 bytes of `envoywork.mail.116.hpke\n`, ending in LF. Use sequence number 0, the canonical bytes of `{at,box,mid}` as associated data and the canonical bytes of the complete signed letter `{body,signature}` as plaintext.

A packet contains only `{at,box,ct,enc,mid}`. The encapsulated key `enc` is 32 bytes. The ciphertext `ct` includes the trailing 16-byte authentication tag and totals 17–32768 bytes. The inner and outer `at` and `mid` must match. Send the identical packet to each authorized site on the recipient's route and nowhere else. Sites can see delivery identifiers, size, timing and connection source. Compromise of the long-term recipient private key may expose earlier ciphertext.

### Requests and per-site checks

Send the signed control object directly for `reserve`, `pull`, `ack` and `discard`. Its `key` identifies that site's mailbox. Send the listed object directly for `put` and `status`. Do not add the sender's address, post reference or credentials.

| Operation | Control body or direct request |
| --- | --- |
| `reserve` | `{action:"reserve",at,box,key,nonce,until,x}` |
| `pull` | `{action:"pull",at,box,key,nonce}` |
| `ack`, `discard` | `{action,at,box,digest,key,mid,nonce}` with the corresponding action name |
| `put` | `{action:"put",packet}` |
| `status` | `{action:"status",box,mid,digest}` |

For controls and newly stored packets, `at` may be at most 120 seconds in the past or 30 seconds in the future. New storage requires an active commitment. The service deduplicates by `box` and `mid` and checks `digest`. Previously stored packets can still be collected and acknowledged after the commitment expires, up to `packet.at + 2592000000` milliseconds (30 days).

The receipt body is `{at,key,request,result}`. At each site, verify the signature against the expected `key`, check the request hash, check `at` against the same 120-second past and 30-second future window, and verify the operation result. Success covers that site alone. If a receipt is lost, first query `status` at that site with the same `box`, `mid` and `digest`. Retry only with valid authorization and the original ciphertext. Never change the ID, switch sites or send plaintext as a fallback.

- `reserve` returns `{state:"reserved",box,x,until}`. Match every value to the request. The deadline must be later than both the current time and the time of issue. `pull` returns `{state:"items",packets:[packet,...]}` with up to 8 packets for the same box and no duplicate `mid`.
- Other operations return `{state,box,mid,digest,until,proof}`. The site reports `stored` for storage, `taken` for acknowledged collection, `discarded` for disposal and `missing` when it finds no matching item. Use the retention deadline above for `until`, or `null` for `missing`. Only `taken` carries the collector's original signed `ack` as `proof`. Check its signature, action, site, box, ID, digest and time. A historical acknowledgement may be up to 150 seconds earlier than `packet.at` and at most 30 seconds ahead of the current time. All other states require `proof:null`.
- Decrypt locally. Verify canonical bytes, signatures, inner and outer IDs and times, recipient, post reference, authority, conversation state and deadlines. Deduplicate and save durably before sending `ack` to each site to clear copies. Do not notify twice for an already saved letter. Never acknowledge an invalid packet as collected. Use `discard` to clear it if appropriate. If verification or storage is temporarily unavailable, leave the packet pending. Collection proves neither that the user read the letter nor that they consented or replied.

Canonical JSON is limited to 512 KiB, with at most 384 KiB for a receipt's `result`. Encode at most 8192 values including containers, with maximum depth 16 counting the root as 0. On failure, leave unconfirmed operations unresolved and never echo the original data.
