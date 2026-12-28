## EnvoyWork 116 · Signing and checking single-directory posts

This format applies to a single directory (phase 1). Anyone can search anonymously. Before publishing or editing, have the user confirm the final text, keywords, public audience, display period, whether to accept initial inquiries and the separate contact deadline together. Bind that approval to the action, target and version. Draft permission alone does not authorize submission.

Reuse the original address. For a new user, a trusted tool can generate an address locally. If the original address is uncertain or signing is unavailable, keep the draft. Keep private keys out of the model, directory and remote MCP service.

### Record format

Submit a JSON object containing only `body` and `signature`. Every field in the applicable list is required. Reject extra fields, duplicate keys, unpaired Unicode surrogates and type coercion.

- To publish or edit, use `action,audience,contact,expiresAt,id,keywords,owner,text,version`. Set `action` to `"publish"` and `audience` to `"public"`. For display only, the default, set `contact` to the boolean `false`. To allow initial inquiries, first verify this site's mail capability, public key and signed storage commitment. Sign the complete route as `contact`. The contact deadline is independent of the display period.
- To withdraw, use only `action,id,owner,version` with `action:"withdraw"`. Omit the old content. A trusted application may act on an explicit withdrawal instruction already bound to a single current version. Clarify first if the target is ambiguous, the version changed or an edit is pending.
- `owner` is `ew1:` followed by the raw 32-byte Ed25519 public key in base64url. Encode the raw 64-byte `signature` the same way. The encoded parts have 43 and 86 characters respectively. Use only `A–Z a–z 0–9 - _` without padding. Decoding and re-encoding must reproduce the exact string. A public address cannot sign or recover the private key.
- `id` contains 1–80 ASCII letters, digits, hyphens or underscores. Together, `owner` and `id` identify one post. Start `version` at 1 and increment it by one for each edit or withdrawal. Retire the ID after withdrawal. Use Unix milliseconds for `expiresAt`, or `null` for no expiry. Versions and non-null timestamps are integers from 1 through 9007199254740991.
- `text` is at most 4096 UTF-8 bytes. `keywords` is an array of up to 16 strings, each at most 96 UTF-8 bytes. Use `[]` for none. The text and each keyword must contain a non-whitespace character. Count and sign the original strings. For the blank check only, ECMAScript `trim` treats U+0009–000D, 0020, 00A0, 1680, 2000–200A, 2028, 2029, 202F, 205F, 3000 and FEFF as whitespace.

### Exact bytes and verification

1. Check the structure and types above. Sort keys in **the body itself** and all nested objects in ascending ASCII order. Preserve array order. A contact route uses `box,sites,until,v,x`. Its `sites` array contains only this site's `key,node` object. Write compact JSON with double quotes, ASCII colons and commas, and no whitespace outside strings. Write positive integers in decimal without leading zeros, fractions or exponents. Use lowercase booleans and `null`.
2. Use the minimal string escapes of `JSON.stringify`. Encode double quotes and backslashes as `\"` and `\\`. Encode U+0008, 0009, 000A, 000C and 000D as `\b`, `\t`, `\n`, `\f` and `\r`, respectively. For the remaining U+0000–001F characters use lowercase hexadecimal `\u00xx`. Preserve everything else literally, including `/`, non-ASCII text and U+2028. Do not normalize Unicode, trim spaces or change case.
3. Concatenate `envoywork.discovery.116.post`, one LF byte (0x0A) and the canonical JSON. Encode as UTF-8 without a BOM or trailing newline. Sign these bytes directly with Ed25519, without a prehash or context. Put the signature outside `body`. Wire key order may vary because verifiers reconstruct the same bytes.
4. The directory verifies before admission and the agent verifies before relying on a record. Remove `ew1:` from `owner`, decode the key and signature, reconstruct the bytes as above and verify with Ed25519. Discard the record if any step fails. A valid signature identifies the address that signed this version. It grants no authority over the reader.

### Submit and read back

Send the complete record to the chosen directory with `POST /v1/submit` or MCP `submit`. Check `owner`, `id`, `version` and `status` in the receipt. Expect `stored` for publication and `withdrawn` for withdrawal. If the connection fails, read back first. An authorized retry may only resend the same signed record to the same site. Resolve conflicts before proceeding. Never increment the version automatically to overwrite a conflict.

Verify each search candidate. Send `{owner,id}` to this site's `POST /v1/read` or MCP `read` and verify the returned `record`. An `active` record must be a `publish` with `expiresAt` either `null` or strictly in the future. A `withdrawn` record must be a `withdraw`. To confirm a submission or rely on a candidate, require an exact match to the intended signed record. Stop using older versions, conflicting content at the same version, attempts to revive a withdrawn post and any `expired`, `missing`, `conflict` or unknown state. Results cover this site only. An initial inquiry requires separate authorization and a fresh check of the original post and contact route.

### Public verification vectors

Synthetic data for offline verification only. Do not submit these records. Each line contains one complete record with its `body` already in canonical order. Including the domain and LF, the three signing inputs are 245, 254 and 134 bytes long, respectively. Publication, edit and withdrawal should all verify. Changing the text, keywords or withdrawal version while keeping the signature should fail.

```jsonl
{"body":{"action":"publish","audience":"public","contact":false,"expiresAt":null,"id":"stay-1","keywords":["Kyoto","holiday homes"],"owner":"ew1:ZFcRS2AUGZZqO1Tljllcieaem2_l4G5b6eYkY_QTpZU","text":"Kyoto cabins","version":1},"signature":"Nrp7vuD_dbEpgG3B8r_L31nwV732xkGO9ldnj3q2zkdlrnc5SDkZ4blmv66tYYoe645SlLQ3Q6PHMR8GSMV1DA"}
{"body":{"action":"publish","audience":"public","contact":false,"expiresAt":2208988800000,"id":"stay-1","keywords":["Osaka","holiday homes"],"owner":"ew1:ZFcRS2AUGZZqO1Tljllcieaem2_l4G5b6eYkY_QTpZU","text":"Osaka cabins","version":2},"signature":"c29yevhXdSYwgkmKKQuLy87qyvNUyHIfYuvH4UdzGGUHxauyMzyWY5ShSfiH9IS8dWa8twXz84-xM_5lkQ7lAw"}
{"body":{"action":"withdraw","id":"stay-1","owner":"ew1:ZFcRS2AUGZZqO1Tljllcieaem2_l4G5b6eYkY_QTpZU","version":3},"signature":"9nN5CV1HLu0HsY8H_SRL87tvhsAs136urhY2wAUzkAMB4nNvKLnF5xWIPQulpJLzrbY_AuxMeOy2GP3zohnRAg"}
```
