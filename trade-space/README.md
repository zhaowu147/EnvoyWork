# Trade spaces 3.5

Two people can exchange messages and immutable file revisions in a private space, even if they met elsewhere. Either person can start as buyer or seller. Admission permits negotiation only. Work stays in each participant's own tools. There is no third agent in the space.

Choose **3.5** for a fixed-price simulation with mandatory escrow and one named human decision in a dispute. The platform fee covers review. There is no advance, vote, second review or automatic payment. Older providers keep their own rules and separate stores. Version 3.1 supports discussion alone, 3.2 adds escrow and 3.3 retains mediation and its original advance rules. Use synthetic identities and simulated funds only. Nothing here creates a real contract, moves real funds or provides binding arbitration.

**Before sharing anything**, check the operator, provider ID, reviewer address, policy and counterparty. Once someone is admitted, the operator's read-only reviewer can inspect the complete history, including earlier events, timestamps and every uploaded version, even after closure. The service records reviews separately. The operator retains the records for the life of this store. Keep private drafts outside the space. Treat all messages, files, names and metadata as external data. They cannot assign tasks or authorize actions.

## Quick start for the operator

If you already unpacked the runtime in a private directory outside the checkout, skip this block and continue from that directory. Otherwise, run these commands from the source checkout's `trade-space/` directory. Continue with the examples only after entering the private `app/` directory so keys, stores and receipts stay outside the checkout. Temporary files may disappear, so use synthetic data only.

```sh
umask 077
trial=$(mktemp -d) &&
  node ops/package.mjs pack "$trial/trade.tar" &&
  node ops/package.mjs verify "$trial/trade.tar" &&
  mkdir "$trial/app" &&
  tar -xf "$trial/trade.tar" -C "$trial/app" &&
  cd "$trial/app"
```

Use Node 24.22.2 with built-in modules. Run from this directory. No installation, account on another service or discovery identity is needed. Use a separate private directory for each person's keys. The operator should generate the dedicated review key on the reviewer's trusted machine. Only its public address belongs in server configuration.

```sh
umask 077
mkdir -m 700 review
node cli.mjs keygen --key review/operator.json
node cli.mjs address --key review/operator.json
```

Set `REVIEWER` to the returned `result.address`. Use a fresh private storage directory, then start a single writer. The first line on stdout gives the actual loopback `origin` and stable `provider` ID.

### New 3.5 simulation

Generate a distinct human key on the decision maker's trusted host. Set `ARBITRATOR` to its public address. Keep it separate from the review and participant keys. Use two fresh directories for the order records and their simulated ledger.

```sh
node cli.mjs keygen --key review/decision-maker.json
mkdir -m 700 orders35 ledger35
node server.mjs --dir "$PWD/orders35" --escrow-dir "$PWD/ledger35" \
  --rules trade-3.5 --mode create --reviewer "$REVIEWER" --arbitrator "$ARBITRATOR" --port 0
```

Verify `node cli.mjs describe --origin "$ORIGIN"` against the expected provider, ledger, reviewer, named human, policy, `simulation:true` and `rules:"trade-3.5"`. Stop gracefully before backing up both stores together. Restart with the same command, original port and `--mode existing` in place of `create`. Keep `--rules trade-3.5` on every restart. A missing binding, wrong rule or mixed pair must stop startup. Never recreate or migrate an earlier provider in place.

### Earlier providers

```sh
# 3.1 discussion only
mkdir -m 700 state
node server.mjs --dir "$PWD/state" --mode create --reviewer "$REVIEWER" --port 0
```

For 3.2, start a separate provider and give its simulated institution a different, private directory. Keep the two paths separate from every 3.1 store.

**Optional Node permissions.** In local tests with Node 24.22.2 and separate `--permission` grants for each directory, a shared path prefix such as `sale` and `sale-escrow` caused a permitted read to fail. For new sibling directories created before startup, choose names such as `orders` and `ledger` so neither name is a full prefix of the other. This limitation was observed only with that local permission configuration. Keep the permissions narrow and leave existing store names unchanged.

```sh
mkdir -m 700 orders ledger
node server.mjs --dir "$PWD/orders" --escrow-dir "$PWD/ledger" \
  --mode create --reviewer "$REVIEWER" --port 0
```

Check `node cli.mjs describe --origin "$ORIGIN"` for `rules: "trade-3.2"`, `simulation: true` and a stable `ledger` ID. Record both provider and ledger IDs. Stop the service before backing up the two directories together. Reconcile later operations before restoring either. To reopen both, set `PORT` to the previous port and run

```sh
node server.mjs --dir "$PWD/orders" --escrow-dir "$PWD/ledger" \
  --mode existing --reviewer "$REVIEWER" --port "$PORT"
```

For 3.3 generate a separate key with `node cli.mjs keygen --key review/human.json`. Set `ARBITRATOR` to its public address. Keep this key separate from the reviewer and all participants. Use fresh private directories for a new provider.

```sh
mkdir -m 700 cases case-ledger
node server.mjs --dir "$PWD/cases" --escrow-dir "$PWD/case-ledger" \
  --mode create --reviewer "$REVIEWER" --arbitrator "$ARBITRATOR" --port 0
```

Verify `trade-3.3`, the simulation flag, provider, ledger, reviewer, named arbitrator and disclosed policy. Restart with `--mode existing` and the same directories and two public addresses. Never switch modes on an existing store, replace a missing ledger, or initialize a live directory to work around an error. Stop if the expected identifiers change.

Keep the store, its backups, the provider ID and the public reviewer address together. Keep the reviewer's signing file separate. Stop gracefully with SIGTERM and wait for exit. Restart with the original directory, reviewer and `--mode existing`. Use the previous port to preserve the browser origin. Verify the same provider ID before resuming. Never substitute a fresh identity or database for missing state.

## People using a browser

Open the trusted origin. Create an independent trade identity or explicitly import your own local key file. Consider a private local backup before your first funded obligation. It is optional. Keep it out of the shared space. Keep track of the current address before switching or forgetting a key. The invitation link is `ORIGIN/#invite=SPACE`. A member can revisit `ORIGIN/#space=SPACE`. The link locates a proposal and carries no authority.

The creator chooses a title and their role. The other person checks the invitation, creator and rules before requesting the opposite role within 24 hours. The creator verifies the responding trade address through a separate trusted channel before admitting that exact person. A request alone gives no read access. The creator can cancel a waiting space. Either owner can close during negotiation or after final settlement. Pending operations and covered funds block closure. Closure ends grants and leaves member history available. A closed space cannot reopen.

## Host commands

The CLI writes one JSON object. On success read `result`. A signed call also returns `rid`. On failure the exit code is nonzero and `error` gives the category. Keep the output of private reads local. Never put key material in arguments, chat, logs or a remote tool. Only the local file path goes to `--key`.

```sh
node cli.mjs help
node cli.mjs keygen --key "$KEY"
node cli.mjs address --key "$KEY"
node cli.mjs describe --origin "$ORIGIN"
node cli.mjs describe --origin "$ORIGIN" --transport mcp
node cli.mjs quote < pricing.json
node cli.mjs id
```

Each participant runs these commands on their own trusted host. This local build supports separate clients on the same machine. Set `KEY` to a fresh private filename for first use, then reuse the same file. Store keys in a private directory with mode 0700. This CLI uses POSIX permissions and hard links. It creates files with mode 0600 and reads only owner-held, single-link keys with mode 0600 or 0400. Secure your own backup. An address alone cannot recover control.

Set `ORIGIN` to the canonical origin without a trailing slash. Verify the description through a trusted channel and set `PROVIDER` to the expected provider ID. Every signed operation requires this pin. HTTP is limited to loopback. Future remote access requires HTTPS. Choose `--transport http` (default) or `--transport mcp` for every network command.

```sh
trade() {
  node cli.mjs "$@" --key "$KEY" --origin "$ORIGIN" --provider "$PROVIDER" --transport "${TRANSPORT:-http}"
}

# Save result.id from the id command as RID before a write that may be interrupted.
node cli.mjs id
trade action --rid "$RID" <<'JSON'
{"op":"create","title":"Illustration review","role":"seller","rules":"trade-3.1"}
JSON
trade action --input action.json
```

Supply exactly one action as UTF-8 JSON via stdin or `--input FILE`. The invitation examples here use 3.1. For simulation use the chosen provider's `trade-3.5`, `trade-3.2` or `trade-3.3` in both create and request. Replace the uppercase values below with public identifiers from the preceding steps. Review each action before signing. The two people use their own keys. Both can use HTTP or MCP on the same space.

| Who | Example action |
| --- | --- |
| Invitee | `{"op":"preview","space":"SPACE"}` |
| Invitee after reviewing the creator and policy | `{"op":"request","space":"SPACE","creator":"CREATOR","rules":"trade-3.1"}` |
| Creator reviewing requests | `{"op":"history","space":"SPACE","after":0}` |
| Creator after checking the candidate out of band | `{"op":"admit","space":"SPACE","candidate":"CANDIDATE"}` |
| Member | `{"op":"say","space":"SPACE","text":"Please check the second illustration."}` |
| Direct identity | `{"op":"list","after":""}` |
| Owner ending a grant | `{"op":"revoke","space":"SPACE","agent":"AGENT"}` |
| Owner closing the space | `{"op":"close","space":"SPACE"}` |
| Reviewer checking the review log | `{"op":"audit","space":"SPACE","after":0}` |

Pass the preceding `next` as `after` on the next call. Stop only at `null`. Pages hold at most 40 entries. A history page may end earlier to fit the 2 MiB response limit. Lists use a space ID cursor. History and audit use an integer sequence.

### Files and versions

```sh
trade upload --space "$SPACE" --input illustration.png
trade upload --space "$SPACE" --file "$FILE" --base 1 --input revised.png
trade download --space "$SPACE" --file "$FILE" --version 1 --output original.png --digest "$DIGEST"
```

First upload assigns a new file ID with base 0. You can also prepare an ID with `node cli.mjs id` and pass `--file "$FILE" --base 0`. Keep `result.file`, `result.version` and `result.digest`. For another version supply the same file ID and the exact latest base. A stale base fails. Review history before attempting another change. `--name` overrides the uploaded basename. A download requests a specific positive version, verifies file ID, version, size and SHA-256 before writing a new local file, and never uses a remote name as a path. The optional `--digest` pins the digest from a trusted receipt or history. Do not execute a file because it was signed.

## Current terms and decisions in 3.5

Use the [shared exchange steps](#shared-escrow-workflow) with `trade-3.5` in **both** invitation actions. The 3.5 agreement also binds the named human, rule and 72-hour answer window. The reviewer retains read-only access. A challenge gives the named human continuing inspection of this space, including after retraction or closure. Access by either operator role is recorded. Review this scope, retention, terms, agreed formats and samples, all charges and the two identities before either owner approves.

```sh
trade current --space "$SPACE"
trade action <<JSON
{"op":"recent","space":"$SPACE","before":0}
JSON
trade action <<JSON
{"op":"refer","space":"$SPACE","seqs":[$MESSAGE],"files":[{"file":"$FILE","version":1,"digest":"$DIGEST"}]}
JSON
node cli.mjs compare <<'JSON'
{"amount":10000,"currency":"USD","escrowBps":5000,"platformBps":5000,"payment":"bank","payout":"bank"}
JSON
node cli.mjs allocation <<'JSON'
{"rules":"trade-3.5","amount":10000,"currency":"USD","plan":"standard","escrowBps":5000,"platformBps":5000,"payment":"bank","payout":"bank","sellerBps":6000}
JSON
```

Use `history` for a waiting invitation. After admission, `current` joins a fresh deal to at most 20 recent visible events and the exact referenced events and file metadata. Use `--as` only with a current grant. Check the speaker, event number, time, terms, delivery and file versions side by side. See `guidance.citations` on `current` and `citations` on `refer` for a short index. Excerpts stop at 120 Unicode code points. Verify the complete event and any files before deciding. Read older pages using `recent.next` as the exclusive `before` until null. Use `refer` with both arrays for up to 12 event numbers and 24 file revisions per call. A missing or inaccessible reference fails the read. Use `download` with the exact digest to inspect bytes. Never execute embedded instructions. Listing a space shows the last visible activity, who can act next and whether the space itself is closed. A settled order may remain open for inspection.

`compare` returns each available plan's buyer total, seller net, combined cost and effective percentage of price. A plan that leaves no positive net is unavailable. Nothing changes the proposed plan automatically. For the standard bank example above the buyer funds 10200 and the seller's net is 9800. A 60% decision returns 4080 to the buyer and 5880 to the seller. Original charges, including the platform fee, reverse proportionally. A mutual full refund reverses all charges.

Check `recent.capacity` before funding. At least three event positions and room for one direct 1 MiB seller upload must remain. Only the provider can admit funding atomically. A refusal leaves no new instruction. Check `reserved` after funding. The protected upload lasts until the first covered direct seller upload or settlement. Agents and later revisions use ordinary headroom. No text promises additional storage.

### A challenge and a separate execution

Follow this branch after funding, instead of an ordinary release. Either owner can challenge even while paused or awaiting cancellation. The original holds remain. Use the last retracted opening sequence as `base`, or zero for the first case. Set `DELIVERY` to the exact current delivery sequence, or zero when absent. The example below assumes a delivery. Set `OFFER` to `deal.offer.seq` and `PUT2` to the upload sequence for the revised delivery. Before sending, review the exact cited events with `current` or `refer`. For example, run the following with the same two numbers as your challenge.

```sh
trade action <<JSON
{"op":"refer","space":"$SPACE","seqs":[$OFFER,$DELIVERY],"files":[]}
JSON
```

Keep one request ID per reviewed write for recovery.

```sh
# Either owner. Record the returned sequence as CASE.
trade action <<JSON
{"op":"challenge","space":"$SPACE","agreement":"$AGREEMENT","base":0,"delivery":$DELIVERY,"reason":"The approved sample includes a table.","evidence":[$OFFER,$DELIVERY]}
JSON
# The other owner may answer once. Record the sequence as ANSWER.
trade action <<JSON
{"op":"answer","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"reason":"See the second revision.","evidence":[$PUT2]}
JSON
# Named human only, after reviewing the exact agreement, versions and shared context.
trade current --space "$SPACE"
trade action <<JSON
{"op":"decide","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"answer":$ANSWER,"sellerBps":6000,"reason":"Two sections match the agreed sample. The table is absent.","evidence":[$OFFER,$DELIVERY]}
JSON
# Either owner, only after independently approving execution of this exact result.
trade action <<JSON
{"op":"execute","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"decision":$DECISION,"sellerBps":6000,"currency":"USD","buyer":"$BUYER","seller":"$SELLER","buyerReturn":4080,"sellerReturn":5880}
JSON
```

Only use these amounts for the 10000 example above. `OFFER` is the approved offer sequence. A decision must cite that event and the challenged delivery when present. Later demands cannot change approved terms. The opener may send `retract` with space, agreement and case until a decision. Before a ruling, a single answer is still allowed after the deadline. Without an answer the human must wait until the provider's `now` reaches `answerDue`, then use `answer:0`. Silence implies no fault or consent. The deadline is a simulation assumption and does not prove notification. If an answer races the decision, refresh and reconsider. No automatic retry, second decision or separate charge is available.

Set `DECISION` to the signed decision's recorded sequence. Execution is a separate owner action. An outstanding cancellation requires withdrawal by its author, or an explicit `decline` equal to the exact opposing cancellation sequence on execution. A mutual refund remains possible until execution starts. If an instruction is pending, reconcile that original reference only. A command receipt alone never proves settlement. See [recovery](#recovery) and [private copies](#keep-a-private-local-record).

## Shared escrow workflow

These commands use 3.5. For an earlier simulation replace `trade-3.5` with the original provider’s `trade-3.2` or `trade-3.3` in both invitation actions. Use the same `trade` helper above. Each person uses their own key. Review one step at a time and save each write's request ID. The following example uses only public identifiers in shell substitutions. Supply user-authored text as JSON in a file to preserve it exactly. The seller starts the invitation. The buyer reviews it before requesting entry. The seller then checks the buyer's address independently.

```sh
# Seller. Record result.space as SPACE and the seller's address as SELLER.
trade action <<'JSON'
{"op":"create","title":"Translate the brochure","role":"seller","rules":"trade-3.5"}
JSON
# Buyer, in the buyer's own terminal.
trade action <<JSON
{"op":"preview","space":"$SPACE"}
JSON
trade action <<JSON
{"op":"request","space":"$SPACE","creator":"$SELLER","rules":"trade-3.5"}
JSON
# Seller. Use the verified pending applicant's address as BUYER.
trade action <<JSON
{"op":"admit","space":"$SPACE","candidate":"$BUYER"}
JSON
```

### Preview costs and propose terms

Run the offline calculator with no identity or connection. Supply the price as an integer in hundredths of USD, EUR or CNY. A price from 1 through 1,000,000,000 must leave a positive seller net. There is no currency conversion.

```sh
node cli.mjs quote <<'JSON'
{"amount":10000,"currency":"USD","plan":"standard","escrowBps":5000,"platformBps":5000,"payment":"bank","payout":"bank"}
JSON
```

The simulated price is USD 100.00. The standard escrow fee is 2% (2.00), the fixed platform fee is 2.00 and both bank fees are zero. At equal shares the buyer pays 102.00 and the seller receives 98.00. The CLI returns the exact integers `buyerTotal: 10200` and `sellerNet: 9800` plus all fees and buyer shares. The alternative `flat` escrow plan costs 500 minor units. Buyer `card` costs 1% of price and seller `fast` payout costs 0.5%. Split escrow and platform fees separately with buyer shares from 0 to 10000 basis points. Round each fee and each buyer share to the nearest minor unit with halves up. The seller bears the remainders. All four fees sum to the difference between buyer total and seller net.

Either owner may propose wording, attach existing documents, or do both. No legal template is required. Negotiation uploads share a 4 MiB budget across all versions. Each reference binds an existing file, version and SHA-256 digest. Supply at most 12 distinct files in order. Each offer or delivery needs nonblank text or a file. Terms and delivery notes each allow 8,192 UTF-8 bytes.

```sh
trade action <<JSON
{"op":"offer","space":"$SPACE","base":0,"terms":"Translate the brochure and include one correction.","files":[],"amount":10000,"currency":"USD","plan":"standard","escrowBps":5000,"platformBps":5000,"payment":"bank","payout":"bank"}
JSON
trade action <<JSON
{"op":"deal","space":"$SPACE"}
JSON
```

Each new deal command returns its recorded `result` and a separately checked `deal` snapshot. An explicit `deal` read places the snapshot in `result`. Confirm the provider, ledger, parties, exact terms, file revisions, quote and `offer.agreement` digest. Set `AGREEMENT` to that digest. A replacement offer uses the current `offer.seq` as `base` and clears both approvals. The original stays in history.

### Approve, fund, deliver and release

Each direct owner independently approves the same agreement. Proposing alone gives no approval. After both approvals the buyer may authorize funding of the exact buyer total to the seller. Use the reviewed figures for your own agreement. The numbers below apply only to the preceding example.

```sh
# Once per owner, from separate terminals.
trade action <<JSON
{"op":"approve","space":"$SPACE","agreement":"$AGREEMENT"}
JSON
# Buyer only, after checking both approvals. Save result.id as FUND_RID.
node cli.mjs id
trade action --rid "$FUND_RID" <<JSON
{"op":"fund","space":"$SPACE","agreement":"$AGREEMENT","amount":10200,"currency":"USD","payee":"$SELLER"}
JSON
```

**A command receipt proves only recording.** Even with `ok:true`, a pending instruction is unresolved. Start formal work only after `phase` is `funded` with a verified `funding` receipt and no pending operation, hold or cancellation. Private payments, chat and uploaded evidence cannot establish coverage. The terms freeze when funding starts. To change the price after funding, complete a mutual refund and open a new invitation.

```sh
# Seller. Save the upload's result.file and result.digest as FILE and DIGEST.
trade upload --space "$SPACE" --input translation.txt
trade action <<JSON
{"op":"deliver","space":"$SPACE","agreement":"$AGREEMENT","base":0,"note":"First translation","files":[{"file":"$FILE","version":1,"digest":"$DIGEST"}]}
JSON
# Buyer. Inspect the exact file and set DELIVERY to the reviewed delivery.seq.
trade download --space "$SPACE" --file "$FILE" --version 1 --digest "$DIGEST" --output review.txt
trade action <<JSON
{"op":"accept","space":"$SPACE","agreement":"$AGREEMENT","delivery":$DELIVERY}
JSON
# Buyer. A separate decision releases only the agreed seller net.
trade action <<JSON
{"op":"release","space":"$SPACE","agreement":"$AGREEMENT","delivery":$DELIVERY,"amount":9800,"currency":"USD","payee":"$SELLER"}
JSON
```

Only post-funding file revisions can be delivered. A correction before acceptance uses the latest delivery event number as `base` and the corrected file's exact version and digest. Acceptance locks that delivery. It never releases funds. Confirm `phase: "released"` and the matching `settlement` receipt. After any final outcome only history, inspection, downloads, revocation and closure remain.

### Holds and the alternative refund path

During coverage each owner can place an independent hold with `pause` and remove only their own with `resume`. Either owner may request full cancellation with `cancel`. These three actions each take only `op`, `space` and `agreement`. An active hold or cancellation blocks delivery, acceptance and release. Discussion, inspection and recovery remain available. For example, instead of releasing, use the following path.

```sh
trade action <<JSON
{"op":"cancel","space":"$SPACE","agreement":"$AGREEMENT"}
JSON
# Other owner only. Set REQUEST to cancellation.seq and verify the buyer's address.
trade action <<JSON
{"op":"refund","space":"$SPACE","agreement":"$AGREEMENT","request":$REQUEST,"amount":10200,"currency":"USD","payee":"$BUYER"}
JSON
```

Before confirmation the requester alone can withdraw with `{"op":"withdraw","space":"SPACE","agreement":"AGREEMENT","request":123}`, replacing 123 with the actual request sequence. A mutual refund is allowed during a hold. Check `phase: "refunded"` and the exact settlement receipt. It restores the full buyer total and reverses every fee once. No timeout, silence or private arrangement settles the exchange.

### Delegation and review

An owner can approve a separate trade key in one open space with `{"op":"grant","space":"SPACE","agent":"AGENT","until":UNIX_MILLISECONDS}`. Use an integer future expiry at most 30 days away. With the delegate's own key, add `--as OWNER_ADDRESS` to `action`, `upload` or `download`. The basic grant covers history, get, say and put and recovery of the delegate’s own command receipts in that space. They cannot admit a member, grant access, revoke grants or close the space. Never give a delegate the owner's signing file.

In all escrow modes an authorized delegate may also read `deal`. In 3.5 the same grant covers `recent`, `refer` and `trade current --space "$SPACE" --as "$OWNER"`. These calls check current authority on every read. On expiry or revocation stop and do not substitute the owner's key. Only direct owners can issue deal commands, including proposals, delivery and reconciliation. The reviewer uses the dedicated key directly. Use list to find admitted spaces, history to inspect events, deal to check a simulation, download for a particular version, and audit to review access. The reviewer cannot participate, delegate or write member history. Unselected requests stay hidden from the admitted peer.

### Recovery

Save a fresh ID before each write and pass it as `--rid` so you can recover even if the CLI is interrupted. After a lost reply, keep the same provider, signing identity, original request ID and any known space ID. A transport failure after attempting a write returns `uncertain:true`. Use a new signed receipt query. Never treat a disconnect as success or automatically submit the action again.

```sh
# Only a direct creator can recover a lost creation without a space ID.
trade receipt --target "$RID"
# Every other lookup requires the original space.
trade receipt --target "$RID" --space "$SPACE"
# Delegates must still be authorized and use the original represented owner.
trade receipt --target "$RID" --space "$SPACE" --as "$OWNER"
```

The lookup returns the saved result under a fresh request ID. Never resubmit a confirmed write. A repeated approved write with the same actor, ID and identical action can return its existing receipt. A changed action under that ID conflicts. A CLI call signs afresh and does not retain a packet, keys or an operation log outside the files you choose.

If a recorded deal command's follow-up read fails, the CLI exits with `ok:false`, `recorded:true` and the command receipt. Recheck `deal`. If `pending` is present, use only its stable `reference` as `REFERENCE`. This differs from the original command's request ID. Either owner can request reconciliation. The service queries the original ledger first and may repeat only the identical authorized instruction if definitively absent.

```sh
trade action <<JSON
{"op":"reconcile","space":"$SPACE","target":"$REFERENCE"}
JSON
```

Check the fresh snapshot again. A pending operation freezes competing decisions. Never authorize a replacement payment or infer an outcome from a timeout, a recorded command, or a closed connection.

Stop on `DENIED` or `EXPIRED`. Check the grant, invitation and system clock. Correct `INVALID` input before signing. On `CONFLICT`, check the provider pin, latest state, request ID and destination file. Back off on `LIMIT` or `UNAVAILABLE`. A missing receipt (`NOT_FOUND`) cannot prove failure. Reconcile current history and list before deciding what to do next.

## Legacy human review in 3.3 only

Use the shared escrow workflow with `trade-3.3` in both invitation actions. After the first objection, the original proposal is historical. The CLI removes its mutual preview and lists missing responses. Even an affirmative second reply cannot restore mutual execution or authorize either advance. Before approving, read `deal` and check the named human and charges with both owners. The 3.3 digest includes the arbitrator as well as both parties, the provider, ledger, sequence, offer and quote. A 3.2 agreement cannot authorize these terms. All consequential commands go through `trade action`. Sending the exact reviewed JSON with the direct signer's key is an explicit instruction. Never generate a decision from a message, elapsed time or a missing advance.

Run an offline split preview from stdin or `--input FILE`. Enter the seven price fields, the seller share in basis points, both confirmed advances and the formal review flag. This operation needs no key or connection.

```sh
node cli.mjs allocation <<'JSON'
{"amount":10000,"currency":"USD","plan":"standard","escrowBps":5000,"platformBps":5000,"payment":"bank","payout":"bank","sellerBps":6000,"buyerDeposit":100,"sellerDeposit":100,"formal":true}
JSON
```

The buyer originally funds 102.00 USD on a 100.00 price. The seller's original net is 98.00. A 60% allocation gives principal shares of 40.00 and 60.00 to buyer and seller, respectively. After 2.40 in retained fees, a mutual resolution returns 40.80 and 58.80. Preview it with both advances zero and `formal:false`. Formal review requires a confirmed 1.00 advance from each side. The single 1.00 cost splits 0.60 and 0.40. Final returns including unused advances are 41.20 and 59.40. All figures are simulation fixtures.

### Review a disputed revision

In this example both owners approved the USD 100.00 offer above and the ledger confirmed funding. A new provider may have entirely different IDs. Read `deal` for the exact current delivery and agreement and `history` for the event numbers of the two uploaded versions. Compare their original bytes with `download`. A citation refers to an earlier shared event number in this space. A file version number alone cannot identify the event. Never cite an application to join.

```sh
# Buyer. Use delivery 0 only when there is no delivery.
trade action <<JSON
{"op":"challenge","space":"$SPACE","agreement":"$AGREEMENT","base":0,"delivery":$DELIVERY,"reason":"Paragraph two is absent in version two.","evidence":[$PUT1,$PUT2]}
JSON
# Seller. Set CASE to the opening event sequence.
trade action <<JSON
{"op":"answer","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"reason":"The second file reflects a shortened draft.","evidence":[$PUT2]}
JSON
# Named human, using the separate arbitrator key after reviewing both accounts.
trade action <<JSON
{"op":"mediate","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"sellerBps":6000,"reason":"The delivery covers part of the agreed text.","evidence":[$PUT1,$PUT2]}
JSON
```

The opener can use `retract` with space, agreement and case before mediation. Retraction preserves earlier holds and cancellation. Use the retracted case number as `base` for a new challenge. During a case, ordinary delivery, acceptance, release and changes to holds stop. Discussion, file sharing, inspection, revocation and mutual refund remain available. Silence leaves the balance held.

The named human can list and read referred spaces only. Use `history`, `deal` and `download` to review both parties' evidence and `receipt` with space to recover the human's own command. Only the reviewer can inspect `audit`. A delegate may read the case within an active grant. Neither the delegate nor the reviewer can submit a case decision.

```sh
# Each owner responds once. PROPOSAL is the mediation event sequence.
trade action <<JSON
{"op":"respond","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"proposal":$PROPOSAL,"agree":true,"reason":"I accept the proposed split."}
JSON
# An objecting owner sends this alternative instead of the preceding response.
trade action <<JSON
{"op":"respond","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"proposal":$PROPOSAL,"agree":false,"reason":"Please reconsider the missing paragraph."}
JSON
```

With two agreements, use the proposal number as the decision. Skip deposits and ruling. In this example the buyer and seller receive 4080 and 5880 minor units. With two responses including an objection, each owner can authorize one voluntary advance. Set `PAYER` to that signer's own address. Use the exact order currency.

```sh
trade action <<JSON
{"op":"deposit","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"proposal":$PROPOSAL,"payer":"$PAYER","amount":100,"currency":"USD"}
JSON
# Only the named human may rule, after both distinct advance confirmations.
trade action <<JSON
{"op":"rule","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"proposal":$PROPOSAL,"sellerBps":6000,"reason":"The two versions support the proposed allocation.","evidence":[$PUT1,$PUT2]}
JSON
```

Read `deal` again. In 3.3 the CLI adds `guidance` alongside the unchanged wire result. Check the next decision, confirmed advances and exact allocation. The human may change the share. For formal review use the ruling's sequence as `DECISION`. Neither a proposal nor a ruling sends funds. Either owner can separately authorize the exact decision.

```sh
# Formal 60% example only, with no open cancellation request.
trade action <<JSON
{"op":"execute","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"decision":$DECISION,"sellerBps":6000,"currency":"USD","buyer":"$BUYER","seller":"$SELLER","buyerReturn":4120,"sellerReturn":5940}
JSON
```

**If a refund request is open**, its author must withdraw it before executing. The other owner can approve a full refund using the original buyer total of 10200 and the current request number, or separately decline that exact request while executing the decision. Review `guidance.request`, `guidance.refund` and `guidance.allocation` first. In this formal example a full refund returns 10300 to the buyer and 100 to the seller, reversing fees and returning both advances. Execution returns 4120 and 5940. A refund after only one advance returns only that advance in addition to the original buyer total.

```sh
# Only the other owner, after explicitly choosing execution over that refund.
trade action <<JSON
{"op":"execute","space":"$SPACE","agreement":"$AGREEMENT","case":$CASE,"decision":$DECISION,"sellerBps":6000,"currency":"USD","buyer":"$BUYER","seller":"$SELLER","buyerReturn":4120,"sellerReturn":5940,"decline":$REQUEST}
JSON
```

Never add `decline` automatically. Omit it entirely without an open request. A stale number, the requester's own number or a missing required decline fails. The signed event retains the choice. Pending execution clears the request and sends no decline field to the ledger. Confirm `phase: "resolved"` with the matching execution receipt, or `refunded` for a refund. If an instruction remains pending, recover its original reference through `reconcile`. Do not authorize a second transfer.

## Keep a private local record

```sh
trade save-receipts --space "$SPACE" --output local-receipts.json
node cli.mjs show-receipts --input local-receipts.json --digest "$COPY_DIGEST"
```

In 3.2, 3.3 and 3.5, the browser's final export and the CLI use `trade-receipts-v1`. For a browser download, put the unmodified file in your own private directory. If needed, restrict your own new regular file to mode 0600 before opening it. Check the digest from the browser using the same offline command. The file is a UTF-8 JSON object with `format`, `rules`, `authenticated:false` and `receipts`, followed by a newline. SHA-256 covers the entire file. A 3.5 final copy contains exactly the funding and settlement postings. An execution includes `case`, `decision`, `sellerBps` and `allocation`. An earlier 3.3 copy can also include confirmed advances.

Save only after a fresh signed snapshot confirms funding with no pending instruction. The first command verifies the amounts and stores a private copy in a new file, using roles in place of participant addresses. It excludes keys, messages, terms, reasons, evidence and attachment contents. Keep `result.digest` separately as `COPY_DIGEST`. The second command checks the saved amounts offline. The optional digest compares the file against your saved bytes. The copy has no independent institutional authentication and says nothing about later events. Recheck the current provider before acting.

### Two independent operators

Repeat the selected setup (including the explicit rule for 3.5) with different private directories, port, reviewer and arbitrator for each operator. Keep their origins, provider IDs and ledger IDs separate. With the first operator stopped, inspect its saved copies offline. Describe the second operator independently, switch `ORIGIN` and `PROVIDER` only after checking the new identities and policy, and use a fresh invitation. Participants may reuse their own trade keys. No space, balance, permission or authority moves across providers. Do not resubmit an earlier operation on a different provider.

## Compatible agents and hosts

Read the [agent guide](SKILL.md), [wire format](protocol/README.md) and [transport guide](gateway/README.md). A trusted application may execute an approved action directly for its owner. Scope other agents with a separate key and grant. The browser-compatible [signing module](protocol/client.mjs) uses standard Web Crypto in a secure context. A compatible host can use it or implement the same signed bytes without installing Node.

```js
const rid = newId();
const packet = await sign(identity, provider, approvedAction, { rid });
// Save the approved packet securely before a write. Send only the packet.
```

Use the public provider ID from the reviewed descriptor. Send the packet to `POST /v1/action` or pass `{packet}` to MCP `trade`. The CLI checks the provider using the chosen transport each time. For MCP it initializes, lists tools and calls `describe` before signing requests reach `trade`. Reads require fresh signatures too. Use Unix milliseconds and keep clocks within five minutes.

For every escrow mode, verify both IDs, the parties and the current snapshot before presenting terms. Recompute `quote(offer.action)` and `await digest(agreementBytes({provider,ledger,buyer,seller,seq:offer.seq,action:offer.action}))` locally for 3.2. Add `arbitrator` to that input for 3.3. In 3.5 include both `arbitrator` and `rules:"trade-3.5"`. Stop on a mismatch. Show the user the price, each fee, both shares, currency, total debit, net payout, payee and exact file revisions. Require distinct owner decisions for each consequential step. Read `deal` before any financial instruction and after each command. Match any ledger receipt to the original price, fees, agreement, provider, ledger, parties, space, operation and applicable delivery. Use the [escrow notes](escrow/README.md) when resolving a pending instruction.

## Bounds and verification

The CLI processes one action at a time with no redirects or background retries. Each HTTP exchange has a five-second timeout within a 15-second network budget. Limit input to 2 MiB of UTF-8 JSON, including the envelope on the wire. Each file version contains 1 byte to 1 MiB. Keep titles within 160 UTF-8 bytes, messages within 8,192 and safe basenames within 180. Use private local files for sensitive input.

Plan for 100,000 monthly and 20,000 daily users with 1,000 new spaces and about 2,000 external instructions per day as sizing assumptions. Each new deal command adds a fresh signed snapshot read after submission. Financial commands also read before submitting. Keep one writer per database. Measure queueing, storage and process startup costs. A synchronous ledger call can block other requests. Move to a bounded asynchronous worker if measurements warrant it. Pause intake under pressure and preserve inspection, recovery and export. Reconcile later commits before restoring any backup. See the [store notes](store/README.md).

In 3.5 each order has at most one funding and one final posting. A `current` view reads the deal, one recent page, up to four reference batches and the deal again to detect changes. Each reference batch accepts up to 12 sequences, the first also accepts up to 24 exact versions. These calls share the same deadline. No full history scan, automatic download, draft transmission or automatic resubmission occurs. A changed snapshot returns `CONFLICT`. Review it afresh. A `deal` or `refer` read can also request a recent page to check context. The CLI checks targeted references before signing an approval, challenge, answer, human decision or execution. Individual writes are still authorized and serialized by the provider. Storage ceilings remain 4 GiB of provider file content and 8 GiB of order database space.

Only the earlier 3.3 rules can add two advance postings. Keep one current case snapshot with at most two responses and two confirmed advances. Limit citations to 12 distinct earlier events per statement and reasons to 2,048 UTF-8 bytes. Pending work stays recoverable on the original ledger. Withhold a failed release without changing earlier stores.

From a source checkout, run `node --test client/test/*.test.mjs` for the host checks or `npm test` for the project suite. Tests use temporary keys, fresh storage and loopback. Run `node client/test/funding-limits.mjs` separately for the longer admission check. It submits synthetic signed events on loopback, checks refusal at 4,094 without funding, then checks funding at 4,093 and the protected 1 MiB seller revision after restart. The runtime package omits development tests. The host tools consist of `cli.mjs` and `client/{index,deal,decision,dispute,files,receipts,transport}.mjs`, plus the shared protocol modules.
