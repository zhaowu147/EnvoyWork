# Trade spaces 3.5 · Signed requests and earlier modes

Use `client.mjs` directly in a secure browser context or Node 24. It needs only Web Crypto and standard web APIs, with no imports. The Node service uses `verify.mjs`. Neither module opens files, starts a server or stores keys. Use independent trade identities. A link, a message or a discovery identity confers no access.

| Call | Result |
| --- | --- |
| `await generateIdentity()` | A portable local object with exactly `{address,privateKey}`. Keep the private file with the trusted host. |
| `newId()` | A fresh 16-byte random value as 32 lowercase hexadecimal digits. |
| `await digest(bytes)` | SHA-256 of a Uint8Array's exact bytes as 64 lowercase hexadecimal digits. |
| `quote(input)` | The eight integer amounts for a simulated escrow price. |
| `agreementBytes(input)` | A fresh Uint8Array containing the canonical agreement and quote under 3.2, 3.3 or 3.5. |
| `allocation35(input,sellerBps)` | A single 3.5 decision with zero advances and zero additional costs. |
| `allocation(input,sellerBps,buyerDeposit,sellerDeposit,formal)` | A 3.3 simulation of both parties' returns, retained fees and review costs. |
| `await sign(identity,provider,action,options={})` | A fresh signed packet. Options may set `as`, `rid` and `at`, defaulting to the signing address, a new ID and the current Unix time in milliseconds. The signature must also verify locally under the supplied public address. |
| `verify(packet,provider,now=Date.now())` | Synchronous validation. Returns a fresh packet with canonical field order. Check current permissions and request receipts in the store on every call. |
| `isAddress(value)` | Boolean syntax check. Require a valid signature for each action. |
| `parseJSON(text)` | Strict JSON decoding before verification, including duplicate-key detection. Reject malformed UTF-8 before passing a string. |

Use the exact packet `{v:1,provider,actor,as,rid,at,action,signature}` directly in HTTP or under MCP `arguments.packet`. The signature covers the ASCII string `envoywork.trade.3.1.action`, one LF byte (0x0A) and the compact UTF-8 JSON object in the listed order without `signature`. Use pure Ed25519 with no prehash, context, BOM or trailing newline. Rebuild the field order below regardless of wire key order. Preserve the original strings without normalization. A valid signature binds the actor to this exact action, including any represented owner. It never proves a grant exists.

A request timestamp within 300,000 ms of the verifier's clock, inclusive, is required even for reads. Reject malformed fields, cross-provider use and signature mismatches with `INVALID`. Reject stale or excessively future-dated packets with `EXPIRED`. A changed owner, filename, file byte, request ID or action requires a different signature. If the outcome of a write is unknown, check its original request ID via a fresh signed receipt request. Never assume failure or create a replacement write on disconnect.

Plan for 100,000 monthly and 20,000 daily users, with 1,000 spaces per day as a sizing assumption. Each accepted request needs one server verification. The largest attachment is 1 MiB before encoding and the transport body limit is 2 MiB. Keep concurrency bounded at ingress and measure per-operation latency and refusals before scaling. Refuse excess work before a write. Preserve inspection and export. A failed check cannot change state or trigger automatic retries.

## Trade 3.5 · One human decision

Pin a fresh `trade-3.5` provider, its independent escrow ledger and its named human
arbitrator. Use the exact rule string in both `create` and `request`. The existing
signed packet domain is unchanged. Ordinary 3.2 escrow and approval controls still
apply, with the separate 3.3 inspection roles. Human review is included in the platform fee.
No advance, proposal, vote, second review or separate review debit is authorized in this mode. The host must
select actions from the pinned provider rules before signing. A provider ID alone
does not encode its rules. The shared packet parser recognizes all supported shapes.
The store applies the bound provider's rules after signature verification.

For `agreementBytes` supply exactly `provider,ledger,buyer,seller,arbitrator,rules,seq,action`.
The 3.5 digest covers UTF-8 `envoywork.trade.3.5.agreement`, one LF, then compact JSON
in order `provider,ledger,buyer,seller,arbitrator,rules,answerWindowMs,seq,action,quote`.
Derive the window and quote locally. The signed offer is unchanged. Never substitute
an older digest or take a caller-supplied window. The shared constant `answerWindowMs`
is 259200000 (72 hours). The frozen `tariff` exports `standardBps,flat,platform,cardBps,fastBps,legacyAdvance`
with values `200,500,200,100,50,100`. Only 3.3 uses the legacy advance.

| Signed keys in order | Checks |
| --- | --- |
| `op:"recent",space,before` | Use 0 for the newest page, otherwise an exclusive positive event sequence. Up to 20 visible events, oldest first. |
| `op:"refer",space,seqs,files` | Supply both arrays. Use up to 12 distinct positive event sequences and 24 distinct exact file revisions. Require at least one reference. |
| `op:"decide",space,agreement,case,answer,sellerBps,reason,evidence` | Named human only. Pin the exact answer sequence, or 0 when none exists and the deadline has been reached. |

Keep array order when signing. A file reference uses `file,version,digest`. Two versions
of one file may appear in `refer`. A given file and version can be named only once.
Each file ID may occur only once within an offer or delivery.
Return the visible union in ascending event order, deduplicated. Reject inaccessible,
missing or inconsistent references as a whole. Both reads use admitted history access
and inspection logging. No extra fields are accepted on a signed request.

A successful `refer` returns `{events}`. A successful `recent` adds the server's `now`
in Unix milliseconds and `capacity:{eventsLeft,spaceBytesLeft,providerBytesLeft,reserved,canFund}`
to the history result. Use the returned `next` as the next exclusive bound, stopping at
null. The headroom is informational. `canFund` describes storage capacity only. The
store rechecks capacity when funding and reserves the first direct seller upload of
up to 1 MiB until used or settled. Neither a read nor this reservation authorizes a charge.

Use the existing challenge, retract, answer and execute shapes. A decision requires
one to twelve distinct visible citations, including the approved offer and the challenged
delivery if any. Preserve the 3.3 reason limits. An answer permits an earlier decision.
Without an answer the human may decide from the recorded challenge time plus the window.
The other party can still answer until the decision commits. A racing answer invalidates
a stale decision. Silence never establishes fault, agreement or permission to pay.
One owner must separately execute the exact ruling. The cancellation safeguards below
still apply. A joint refund remains possible until execution begins.

Use `allocation35` with the seven price fields and the exact decision share. It returns
the same twelve fields as the allocation below, with both costs zero and no advance
returns. On a USD 100.00 standard bank order with equal fee shares, a 6000 bps award
returns USD 40.80 to the buyer and USD 58.80 to the seller. A full refund returns the
original buyer total. Reject instructions that add any proposal, advance or review fee.

## Interoperable bytes

1. Generate a dedicated Ed25519 key pair on the trusted host. The address is `trade1_` followed by the 32 raw public key bytes encoded as 43 unpadded base64url characters. The portable `privateKey` is the unpadded base64url encoding of a DER PKCS#8 Ed25519 private key. Use the 48-byte RFC 8410 form with the fixed hexadecimal prefix `302e020100300506032b657004220420` followed by the 32-byte seed. Keep private data out of packets, tool calls, transcripts and logs. A local import must verify that the key and address match. The signer checks its own signature under the supplied address before returning it. To check a file locally, sign a fresh list request with a fresh random provider ID and discard the packet without transmitting it.
2. Use the integer `v=1`, the pinned provider ID string, the signing address in `actor`, the represented owner's address in `as`, an independent request ID in `rid`, the positive Unix time in milliseconds in `at` and the exact action. All versions share the 3.1 wire domain. A provider is permanently bound to one of `trade-3.1`, `trade-3.2`, `trade-3.3` or `trade-3.5`. Provider, ledger, request, space, file and external reference IDs are 32 lowercase hexadecimal characters. A direct request has `actor=as`. Delegation never substitutes the owner's key for the actor's key.
3. Encode the unsigned fields in order `v,provider,actor,as,rid,at,action` with the exact nested order below. Use compact JSON with no whitespace outside strings. Strings use ECMAScript `JSON.stringify` escaping. Encode double quote and backslash as `\"` and `\\`. Use `\b`, `\t`, `\n`, `\f`, `\r` for U+0008, 0009, 000A, 000C and 000D respectively. Encode remaining U+0000 through U+001F as lowercase hexadecimal `\u00xx`. Leave slashes and other Unicode scalar values literal. Preserve case, spacing and line breaks. Use integers in the safe range through 9007199254740991. Write decimal digits without leading zeros, a plus sign, fractions, exponents or negative zero.
4. Prefix the domain and LF as specified above. Sign the complete byte string once. Encode the 64-byte signature as 86 unpadded base64url characters in the packet's final `signature` field. Base64url uses only ASCII letters, digits, hyphens and underscores. Reject every alternate spelling, including nonzero unused bits. Use the same packet in both transports. Neither the HTTP path nor JSON-RPC wrapper is signed.
5. Before verification, reject unknown, missing or duplicate fields, unpaired surrogates, type coercion and noncanonical number spellings. Detect duplicate keys after JSON escape decoding at every level. A parsed object alone cannot reveal discarded duplicates. The parser accepts at most 2 MiB of UTF-8, 32 nested levels above the root and 32,768 values including containers. Check the pinned provider and verify with the public key in `actor`. The store independently checks current permissions, deadlines, roles, references, version bases and receipt ownership.

## Exact action fields

Every row lists the complete object key order, starting with `op`. Use the operation name as its string value. No optional properties or null placeholders are allowed. The two receipt forms are separate shapes.

| Operation | Key order | Checks |
| --- | --- | --- |
| create | `op,title,role,rules` | Title is 1–160 UTF-8 bytes. Role is `buyer` or `seller`. Use the pinned rules version. |
| preview | `op,space` | Signed read of the pending invitation. |
| request | `op,space,creator,rules` | Bind the creator's trade address and the pinned rules version. |
| admit | `op,space,candidate` | Bind the verified candidate's trade address. |
| close | `op,space` | Owner action. |
| say | `op,space,text` | Preserve 1–8192 UTF-8 bytes of participant text. |
| put | `op,space,file,base,name,content` | Use a new file ID and integer base 0 initially. For revisions, use the existing ID and latest positive version as base. See file encoding below. |
| grant | `op,space,agent,until` | Agent's trade address and a positive Unix millisecond expiry. The store checks that the grant ends in the future and within 30 days of issuance. |
| revoke | `op,space,agent` | Bind the agent's trade address in this space. |
| receipt | `op,space,target` | Supply the exact space and the original write's request ID as target. |
| receipt | `op,target` | Only the original creator may recover a lost creation result without knowing the space ID. |
| list | `op,after` | Direct caller. Start with the empty string, then use the returned space ID cursor. |
| history | `op,space,after` | Nonnegative integer cursor, initially 0. |
| get | `op,space,file,version` | Exact file ID and positive integer version. |
| audit | `op,space,after` | Reviewer only. Nonnegative integer cursor, initially 0. |

Use a basename of 1–180 UTF-8 bytes. Reject all-whitespace names, a trailing ASCII space or period, control characters, U+202A–202E, U+2066–2069, path separators and the characters `< > : " | ? *`. Reject the device names CON, PRN, AUX, NUL, COM1–COM9 and LPT1–LPT9, including any extension, case-insensitively. Never interpret a supplied name as a local path. Encode 1–1048576 raw bytes as canonical standard base64 with `+`, `/` and required `=` padding, zero unused bits and no whitespace. The maximum encoded length is 1398104 characters. Compare the download's SHA-256 digest over the **raw bytes** with the expected lowercase hexadecimal digest for that exact version.

## Additional 3.2 actions

Simulation providers under 3.2, 3.3 and 3.5 support these actions. Prefix every row with `op,space` in that order.
Use a positive safe integer for each event reference except `base`, which permits zero for the
first revision. Each agreement ID is a 64-digit lowercase hexadecimal SHA-256 digest.

| Operation | Remaining keys in order | Authorization |
| --- | --- | --- |
| deal | none | Admitted owners, current delegates and logged reviewer. Owners and reviewer retain history after closure. |
| offer | `base,terms,files,amount,currency,plan,escrowBps,platformBps,payment,payout` | Either owner, against the current offer before funding. Resets both approvals. |
| approve | `agreement` | Each owner separately. |
| fund | `agreement,amount,currency,payee` | Buyer after both approvals, for buyer total to the seller. |
| deliver | `agreement,base,note,files` | Covered seller, against latest unaccepted delivery, with post-funding revisions only. |
| accept | `agreement,delivery` | Buyer locks the latest delivery without paying out. |
| release | `agreement,delivery,amount,currency,payee` | Buyer separately authorizes seller net to the seller for the accepted delivery. |
| pause, resume | `agreement` | Either owner sets or lifts their own hold. |
| cancel | `agreement` | Either owner requests a full refund. |
| withdraw | `agreement,request` | Requester withdraws the exact current cancellation. |
| refund | `agreement,request,amount,currency,payee` | Other owner confirms that request, returning buyer total to the buyer including all fees. |
| reconcile | `target` | Either owner uses the original pending external reference. |

Each write in this table requires a direct principal. Preserve `terms` and `note` exactly, each
0–8192 UTF-8 bytes. Require nonblank text or at least one file. The ordered `files` array has
0–12 distinct file IDs. Each entry has exactly `file,version,digest` in that order, a positive
version and 64 lowercase hexadecimal digits for the raw file SHA-256. Reject a repeated file
even with a different version. Reordering the files changes the signed bytes.

`quote({amount,currency,plan,escrowBps,platformBps,payment,payout})` accepts extra fields.
Use integer hundredths in USD, EUR or CNY, price 1–1000000000. Reject invalid choices,
unsafe numbers and nonpositive seller net with `INVALID`. Return exactly
`{escrowFee,platformFee,paymentFee,payoutFee,buyerEscrow,buyerPlatform,buyerTotal,sellerNet}`.
Round each fee and each buyer share separately to the nearest hundredth, halves up.
The simulated `standard` plan costs 200 basis points of price, `flat` costs 500 minor units, and the
platform charges exactly 200 minor units once. Payment by `bank` costs zero, `card` adds 100 basis
points of price to the buyer. A `bank` payout costs zero, `fast` deducts 50 basis points of price
from the seller.
Both shares independently range from 0 to 10000 basis points of the respective rounded
escrow and platform fees. The seller pays each remainder. Add both buyer shares and the
payment fee to the price for the buyer total. Deduct both seller shares and the payout fee
from the price for the seller net. At a price of USD 1,000.00 (100000 minor units), standard,
bank both ways and 5000 for both shares, the buyer pays 101100 and the seller receives 98900.
Use the exact applicable total, original currency and beneficiary's trade address in each
transfer authorization. All tariffs and balances are simulated.

`agreementBytes({provider,ledger,buyer,seller,seq,action})` returns the UTF-8 bytes of
`envoywork.trade.3.2.agreement`, one LF and compact JSON with the exact ordered keys
`provider,ledger,buyer,seller,seq,action,quote`. Use distinct buyer and seller addresses,
the positive offer event sequence, the complete canonical offer action and its recomputed
quote. Use the same string and integer rules as for signing. Compute the agreement ID with
`await digest(agreementBytes(input))`. Changing the provider, ledger, parties, sequence,
terms, file order or charges changes this ID.

For an offline encoding check, use the following synthetic values. The addresses are
placeholders for the digest test only. The resulting byte string is 781 bytes. Its SHA-256 is
`145f04af36a73c8b9dfed23fb398ff0663ba4841b2879ca919c99181b0204656`.

```js
const bytes = agreementBytes({
  provider: 'a'.repeat(32), ledger: 'b'.repeat(32),
  buyer: 'trade1_' + 'A'.repeat(43), seller: 'trade1_' + 'B'.repeat(42) + 'A', seq: 7,
  action: {
    op: 'offer', space: 'c'.repeat(32), base: 0, terms: 'One revision.\nKeep the source.',
    files: [{ file: 'd'.repeat(32), version: 2, digest: 'e'.repeat(64) }],
    amount: 12375, currency: 'EUR', plan: 'standard', escrowBps: 3333,
    platformBps: 7525, payment: 'card', payout: 'fast',
  },
});
```

Read `deal` after commands. A command receipt alone establishes no coverage or payout.
Only the original [simulated ledger](../escrow/README.md) can confirm a financial result.
During a pending operation use the existing reference for recovery. A pause or open
cancellation blocks delivery, acceptance and release. Mutual refund remains possible
while paused. No timeout causes settlement. Keep inspection and recovery available.

For the 3.5 variant of this encoding example, add `rules: "trade-3.5"` and
`arbitrator: "trade1_" + "C".repeat(42) + "A"` to the input. Do not supply a
window or quote. The canonical byte count is 894 and the SHA-256 digest is
`20b219207cf1ec5959549ad0b693cf15ca026514726c64441758eafd96c52153`.

## Legacy 3.3 dispute simulation

The proposal, response, advance and ruling steps below apply to `trade-3.3` only.
For 3.5 reuse the forms for `challenge`, `retract`, `answer` and `execute` with the
single-decision timing and authorization rules above. In 3.5 the opener may retract
until a decision is recorded.

Use `trade-3.3` only on a fresh simulation provider with mandatory escrow and a pinned
human arbitrator distinct from both owners and the reviewer. Both invitation actions
use these rules. Add the arbitrator address to the agreement input. The domain becomes
`envoywork.trade.3.3.agreement` followed by LF. The compact JSON key order is
`provider,ledger,buyer,seller,arbitrator,seq,action,quote`. Omit the field entirely
under 3.2. Never reuse a prior digest. All packet signatures retain the original wire domain.

Each action starts with `op,space,agreement`. The remaining fields are mandatory except
for the conditional last field of `execute`.
Case, proposal and decision are positive event sequences. Reasons are nonblank and
1–2048 UTF-8 bytes. Preserve the order of 0–12 distinct positive evidence event numbers.
Mediation and ruling each require evidence. The store checks that every citation is earlier,
visible to both owners and in this space, excluding membership requests.

| Operation | Remaining signed keys | Direct signer |
| --- | --- | --- |
| challenge | `base,delivery,reason,evidence` | Either funded owner. Use the last retracted challenge and current delivery, or zero for each absent reference. |
| retract | `case` | Opener before mediation. |
| answer | `case,reason,evidence` | Other owner before mediation. |
| mediate | `case,sellerBps,reason,evidence` | Referred arbitrator after the answer. |
| respond | `case,proposal,agree,reason` | Each owner once, with a boolean and reasons. |
| deposit | `case,proposal,payer,amount,currency` | Each owner pays 100 minor units once after both responses with at least one objection. |
| rule | `case,proposal,sellerBps,reason,evidence` | Referred arbitrator after both confirmed advances. |
| execute | `case,decision,sellerBps,currency,buyer,seller,buyerReturn,sellerReturn`, then `decline` only as described below | Either owner separately authorizes the exact outcome and both nonnegative returns. |

An active challenge freezes ordinary fulfillment. With two affirmative responses, use
the proposal sequence as the decision. An objection requires a later ruling and both
advances. Neither the decision nor silence settles the order. A joint refund can still reverse
all charges and any advances before execution. Confirm the result with a fresh `deal` read
and recover an uncertain transfer with its original reference. A delegate cannot exercise a person's dispute rights.

An open cancellation blocks ordinary execution. Its author must withdraw it first.
The other owner may either confirm the refund or explicitly decline that exact request
when executing the agreed proposal or final ruling. Only in the latter case append
`decline` as the last signed field of `execute`, with the positive cancellation event
sequence. Present both alternatives, the request and the exact returns before confirmation.
Keep this field in the signed event and out of the escrow instruction. Reject stale or
self-declined requests. Otherwise omit the field entirely.

The arbitrator can list and inspect referred spaces only, including historical files,
deal and events, and can recover their own command receipts by space and target.
Their inspections are logged, including after closure. Only the reviewer may read that
log. Neither special role may be an owner or delegate at this provider. The arbitrator
cannot execute the outcome or move funds.

Use the same seven price fields as `quote`. For `allocation`, require an integer
`sellerBps` from 0 to 10000, advances of 0 or 100 each, and a boolean `formal`.
Formal review requires both 100. Multiply price, each original charge and seller net
separately by the seller share and round each half up. The buyer gets the principal
remainder. Subtract seller payout and the four retained charges from the original buyer
total for the buyer refund. Under formal review, the buyer covers the same rounded share
of a single 100-unit charge and the seller covers its remainder. Otherwise both costs are
zero. Add each advance and deduct that person's cost to obtain the final returns.
The result order is `buyerPrincipal,sellerPrincipal,keptEscrow,keptPlatform,keptPayment,keptPayout,buyerRefund,sellerPayout,buyerCost,sellerCost,buyerReturn,sellerReturn`.

For a 10000-unit USD standard price, bank both ways and equal shares of each fee,
a 6000 bps decision returns 4080 to the buyer and 5880 to the seller by agreement.
Formal review with both advances returns 4120 and 5940. Reject a ruling backed by
one advance. A joint refund with one advance returns that advance in full.

## Authorization and recovery

An invitation permits a preview and a request. Confirm the responding address independently before admission. Only an admitted pair can exchange messages and revisions. A grant in an open space covers history, get, say and put for that owner and space, plus deal inspection for escrow providers and recent and refer reads on admitted 3.5 spaces. Mere possession of a signed packet never extends a grant. After admission, the configured reviewer may inspect the shared record, including earlier events and historical file bytes, even after closure. Reviewer access is logged separately. A message or upload alone cannot establish an agreement.

A successful write returns its space and event sequence. Creation also returns the invitation expiry. A file write additionally returns the file ID, version and digest. Keep the original request ID and approved action in protected local state. For an uncertain outcome, sign a fresh receipt query using a new request ID, the original actor and represented owner, and the original request ID as target. Missing receipts do not establish failure. Reconcile with current state before deciding what to do next.

An authorized retry can reuse the original packet while fresh. When a fresh signature is necessary, preserve the actor, represented owner, provider, original request ID and exact action. A new timestamp does not turn an identical write into a new event. Reusing the same actor and request ID for a different write conflicts. Never replay private reads without current permission. Pause on lost identity or changed provider. Never fall back to unsigned access.

The local signer refuses a verbatim copy of its own encoded private key in the title, message, terms, delivery note, dispute reason, filename or uploaded bytes, and the raw PKCS#8 key in file bytes. This guard returns `DENIED`. It cannot detect arbitrary secrets or transformed copies. The trusted application must still check disclosure permissions. Unsupported Web Crypto operations return `UNAVAILABLE`. Parser depth and value-count limits return `LIMIT`. No module retries on its own.

## Offline verification example

This synthetic request is fixed for testing. Do not submit it. Set the verifier clock to the packet's `at`. The JSON fields already have canonical order. Remove only the final signature field and prepend the signing domain and LF. Reordering wire fields should still verify. Changing a line break or the represented address must fail.

The signing input is 381 bytes.

```json
{"v":1,"provider":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","actor":"trade1_I5pcsChuVZYSlYzxe9oZAOtXfISrU-SvCQocFV1vh1o","as":"trade1_I5pcsChuVZYSlYzxe9oZAOtXfISrU-SvCQocFV1vh1o","rid":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","at":1800000000000,"action":{"op":"say","space":"cccccccccccccccccccccccccccccccc","text":"Please review \"Draft 2\".\nKeep both versions."},"signature":"iT9fhFv3fHkzYkDDTBky7miVGW5rmNYV5m9jmSHb87Y4f2KEKLe4_6srpQw-qgADFnuXqTJYLzz3fdwhttszDg"}
```

## Local checks

Run `node --test protocol/test/*.test.mjs` from the source directory under Node 24. The suite uses temporary in-memory identities and the public vector above. It requires no server, network connection or private files. It checks every action, raw and nested JSON, canonical signature bytes, altered fields, mismatched keys, freshness, file and text limits, duplicate keys and deterministic retries. These checks cover the protocol boundary. Admission, grants, persistence, recovery of actual receipts and browser interaction require separate application tests.
