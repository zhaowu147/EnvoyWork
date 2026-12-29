# Trade space browser checks

Open the exact loopback origin served by the operator. The browser signs locally. Create an independent address or choose a local key file and confirm its public address before saving. Use a trusted, private browser profile. Saved keys are accessible to this origin and anyone using the profile. Removing browser data or changing the origin may cut off access. Keep a secure local copy. Switching leaves keys on this device. Forgetting a key removes its local copy, without changing the shared record.

A link only locates an invitation. Check the operator and the other person's full address outside this site. Requests remain pending until the creator selects and confirms one address. A second applicant must not see the space. After admission the reviewer can see all shared events and every version, including earlier events and closed spaces. Reviewer reads are logged. An agent must open a specific space on behalf of a participant with a current grant. A revoked agent cannot read again or make changes. Never treat a note or file as authority.

The browser requests up to 40 items at a time. It never polls. Use Refresh to check for changes and page through longer histories. Each download checks the exact recorded revision, size and digest before saving. A file is at most 1 MiB. A failed upload must leave earlier versions intact. Under load keep reads and export available and pause new submissions. One browser journey is a functional check, not a capacity measurement.

A write starts only after its request reference is stored locally. On interruption, check that reference with a fresh signed receipt lookup. Creation alone may omit the space. A missing receipt does not imply failure. Never send a replacement automatically. On a provider change, stop and check the original operator and store before proceeding.

## Run both browser journeys

Use Node 24, a local Playwright installation with its matching WebKit build, and installed Google Chrome. These are test tools only. No browser package ships with the service. From the project root, set `PLAYWRIGHT_ENTRY` only if Playwright is outside normal module resolution. Replace the example below with the absolute path to that installation's `index.mjs`.

```sh
export PLAYWRIGHT_ENTRY="/absolute/path/to/node_modules/playwright/index.mjs"
cd trade-space
node web/test/browser.mjs
```

Without arguments the script creates a private temporary directory, a fresh reviewer and a new service on a loopback port. It closes the service and removes the keys and database on exit. The screenshot directory is separate and its path is printed on success. To choose the destination, pass `--out` with a new directory name in an existing private parent.

To check a service that is already running, provide its exact loopback origin without a trailing slash and the absolute path to the synthetic JSON reviewer file created for that store. Run the script from the development tree even when the service runs from an extracted package. Use only a disposable operator and store. Each run creates two closed spaces and leaves review records there. It does not start, stop or remove an externally supplied store.

```sh
node web/test/browser.mjs --origin "$ORIGIN" --reviewer "$SYNTHETIC_REVIEWER_FILE" \
  --out "$(mktemp -d)/screens"
```

Each browser uses separate fresh profiles for the creator, applicant, delegated agent and reviewer. All sign in through the page. The buyer starts in Chrome and the seller starts in WebKit. The script checks local reload, invitation privacy, exact-address approval, a message with markup as plain text, a size refusal, two revisions, a stale upload, verified downloads, a scoped grant, revocation, closure, reviewer access, its audit, switching and forgetting. Chrome also takes the browser offline for creation, reconnects, checks for a receipt and explicitly retries the identical packet. No server response is substituted. This case interrupts delivery before a receipt exists. It does not simulate a crash during a database commit.

Inspect the PNG files locally. They contain synthetic public addresses and invitation links. The checks cover 1440 × 900 and 390 × 844 in opposite roles, plus invitation layouts at 320 × 640 and 844 × 390. The landscape image captures the viewport. The script checks overflow, header alignment, control heights and visibility of the creator's address. Browser viewports do not test a physical keyboard or device. On failure the script reports the stage and test lines. Keep the store and browser profile private if investigating a failed external run.

## Local key and recovery limits

The trade key is stored in this origin's browser storage without a separate password. Use **My address** to save a private local backup. A key file allows full use of the address. Never upload it as a revision. Local inspection checks a signature before offering import. A key is saved only after confirmation. The active address is scoped to the tab. Reopen a delegated space using the owner's address and the original space link. Delegation never becomes the default for later sessions.

Only the current page keeps the original uncertain signed packet in memory. A missing receipt allows explicit replay of the identical packet while it is still fresh. Reloading keeps the receipt reference, not the attachment or message. If no receipt is available after a reload, check the shared record and keep the reference before setting it aside. Setting aside a reference does not cancel a request or establish that it failed. Never replace an unresolved creation by opening another invitation without checking first.

## Funded exchange in simulation mode

Use a fresh operator and a separate simulated ledger. After admission, the Agreement tab is available with `trade-3.5`, `trade-3.2` or `trade-3.3` when the provider advertises simulation and pins a ledger. A 3.1 provider never loads this tab or requests a deal. Both owners can propose an exact version with text, existing file revisions or both. Review the two fee shares, beneficiaries and channels before sharing. Editing a proposal creates a new version and clears both approvals. Sharing a proposal never approves it.

Both owners approve the same digest. The buyer then authorizes the quoted total. Only a matching ledger receipt starts coverage. A negotiation attachment cannot count as a delivery. The seller may replace an unaccepted delivery using new, covered files or text. The buyer accepts an exact delivery and separately authorizes the net payout. Either owner can pause. Each can remove only their own pause. A refund request blocks release. Its author can withdraw it and only the other owner can confirm the full refund, including all fees, even while paused. Settled spaces keep the record and cannot be reused. Grants never authorize order actions. The reviewer can inspect every version and the separate review log.

Read the current deal after each command and check it again before authorizing a change. A recorded financial command alone proves no payment. If a receipt is missing, check the command first, then review the deal. Use the pending reference to check the same ledger instruction. Do not send a replacement. A mismatch in parties, terms, totals or the ledger must prevent action. Files remain limited to 1 MiB each, 4 MiB total during negotiation. Up to 12 distinct files can be attached per proposal or delivery. The browser only reads more history on request. It keeps drafts local and uses the operator's bounded pages. A slow ledger can stall this single writer. Pause new work before storage or response budgets run out and preserve both stores for recovery.

### Repeat the 3.2 browser checks

Keep the original 3.1 command above. Use the same optional external Playwright entry point for the separate simulation test. From the development tree, run either command below. The first creates and removes its own private service and stores. The second uses the running operator started with `--escrow-dir`, its own synthetic reviewer key and a fresh screenshot directory. It never changes that operator's files directly.

```sh
node web/test/deal-browser.mjs
node web/test/deal-browser.mjs --origin "$ORIGIN" --reviewer "$SYNTHETIC_REVIEWER_FILE" \
  --out "$(mktemp -d)/screens"
```

Each run creates four synthetic spaces, two per engine. A buyer starts the translation case and a seller starts the refund case. The test signs in through the page, inspects a proposal as a delegated agent, revokes access, refuses outdated approvals and acceptance, checks the two delivered versions byte for byte after closure, and reads the review log. The USD 1,000.00 case checks a buyer total of USD 1,011.00 and seller proceeds of USD 989.00. The EUR 123.45 case uses flat escrow, unequal shares, card payment and fast payout. It checks EUR 127.85 and EUR 119.00 respectively, independent holds, withdrawal and a full refund during a remaining hold.

Both engines pause payment from the seller's browser while the buyer has already checked the release box. The buyer must see the pause immediately when submitting, with no release sent. They also take the buyer offline before the status check, reload the record after reconnecting and verify that the unsent message survived. Chrome then pauses delivery of the real release response and reloads before the page can consume it. The owner checks the saved command reference and the script verifies a single authorization.

Both engines in self-hosted mode temporarily move only the test's own idle ledger directory aside before funding, restore it in a finally block, and recover the pending instruction after reload. External mode runs with the operator's ledger continuously available. There are no substituted responses or service test switches.

For funding in both cases, release and refund, the script opens each confirmation afresh at 1440 × 900, 390 × 844, 320 × 640 and 844 × 390. It checks initial focus at the heading, zero initial scroll and the visible amount and full recipient address before any scrolling. It then uses the wheel and verifies that both the checkbox and submit button are reachable. Files ending in `-top.png` and `-bottom.png` include the engine, journey, decision and width. An unsubmitted confirmation is cancelled before changing size. The script completes each decision once. These are browser viewport checks on a local machine, with simulated amounts only.


## Legacy 3.3 dispute simulation

A `trade-3.3` provider pins a named human arbitrator as well as a separate read-only reviewer and ledger. Check the arbitrator's full address and costs before approving. Only a funded order can be referred. A referral suspends ordinary delivery, acceptance, release and pause changes. It leaves shared messages, files, inspection and the two-person refund route available. Withdrawing the case before mediation preserves the earlier holds and any refund request.

An open refund request blocks ordinary execution. Its author must withdraw it first. The other owner can approve the refund or explicitly decline that exact request while executing an existing decision. Check both outcomes and confirm the refusal separately. A stale financial confirmation closes on a verified conflict and the browser reads the current status again. If a response is lost, use Check receipt. An unsent message remains on the device during a refresh.

A reason can use up to 2,048 UTF-8 bytes. Cite up to 12 earlier shared events by number, excluding entry requests. A file event identifies an exact immutable revision. The named human can see the whole referred record and must cite evidence when proposing a split or ruling. A reviewer can inspect the record and access log but cannot decide a case. A delegate cannot represent an owner for case actions.

Two positive responses make the proposal executable without an extra fee. The first objection makes the proposed split historical, even if the remaining owner later supports it. If either person objects, both must first respond and then separately advance 1.00 in the order currency for a formal ruling. There is one combined simulated cost of 1.00. Silence, missing advances or a ruling alone never move funds. Check the principal split, retained charges, net amounts and advance returns for each person. One owner explicitly requests execution. The ledger confirmation establishes the final outcome. Recover an unknown command by its original receipt and a pending posting by its own reference.

There is one current snapshot, at most two responses and two advances per case, and at most one outstanding ledger instruction. The browser signs a fresh deal check before submitting a decision and reads the record again afterwards. It draws evidence from loaded history, without one request per citation. Load the remaining pages before selecting evidence. On a mismatch stop and refresh. Preserve both stores for recovery. Do not open a new mode on an existing database.


### Run the dispute journeys

From `trade-space` with the browser tools described above, choose one command. The first creates a fresh 3.3 service. The second tests a separate, disposable loopback process with its own two synthetic role files, such as an operator started from the extracted package. Never use either command with personal keys or an existing business store.

```sh
node web/test/dispute-browser.mjs --out "$(mktemp -d)/screens"
node web/test/dispute-browser.mjs --origin "$ORIGIN" --reviewer "$SYNTHETIC_REVIEWER_FILE" \
  --arbitrator "$SYNTHETIC_ARBITRATOR_FILE" --out "$(mktemp -d)/screens"
```

The default `node web/test/dispute-browser.mjs` deletes its temporary screenshots with the private test stores. Use `--out` with a new directory in a private parent to retain screenshots. Treat them as local review material. They show synthetic public addresses and file names. The console reports the test stage and result without printing packets, role files or paths. External mode leaves six synthetic spaces and the audit records in the supplied store. It never stops the operator or moves its files.

Each engine uses four separate profiles per journey. The named arbitrator checks both file revisions byte for byte and must cite evidence. The reviewer checks the logged inspections after closure. Both owners approve a USD 100.00 order before the buyer funds USD 102.00. Both proposed splits and rulings use a 60% seller share.

- With an objection and two confirmed advances, a human ruling allows execution for USD 41.20 to the buyer and USD 59.40 to the seller. The first execution preview becomes stale before signing. The test then delays a signed request while the other owner withdraws the refund request. It forwards the original request, checks a real conflict and requires new consent for the new request number. No response is substituted.
- With two agreements the returns are USD 40.80 and USD 58.80, with no advances or ruling. This journey includes withdrawing and reopening a case.
- With one seller advance, a joint refund returns USD 102.00 and USD 1.00 respectively. In self-hosted mode the contested journey also takes only its own ledger offline temporarily and checks the pending advance after a page reload.

The script checks the execution dialog on 1440, 390, 844 landscape and 320 pixel viewports. It verifies that the heading starts focused, both amounts are visible without scrolling and the last checkbox repeats both amounts. These are desktop browser and simulated viewport checks. They do not cover physical devices or a real payment provider.

## One decision in the 3.5 simulation

Use an independently created `trade-3.5` provider with its own simulated ledger and designated human arbitrator. The browser shows the provider's rule set. Older operators keep their original agreements and permissions. Before either owner approves, compare the plans with the chosen split and channels. A disabled quote does not change the selected plan. Funding needs room for its instruction, its receipt and a direct seller upload of up to 1 MiB. The displayed headroom is a recent observation. The service checks it again when recording the instruction.

Only a funded order can enter review. Cite shared messages and exact versions in place. The reason and selected entries stay on this page until confirmation. The named human inspects the approved terms and actual delivery together. They must cite both entries if a delivery exists. There is one answer and one decision. After a reply or 72 hours of provider time, the human can decide. A late reply remains possible until then. An intervening answer invalidates an unsubmitted decision. Silence grants no permission. No advance, second review or extra review charge applies. Either owner separately executes the exact result. A pending refund still needs withdrawal, joint acceptance or explicit refusal of that precise request by the other owner during execution.

A recent page contains at most 20 visible events. The browser obtains the current deal and requests only specific missing events and exact versions. The lookup accepts up to 12 event numbers and 24 versions per call. Older pages load only on request. An unverifiable delivery must block acceptance. An eligible owner can still pause. The list uses up to 40 rows in a single request. No background polling or per-row fetches. Retain the matched stores if intake fails. Check uncertain commands by their original references. A simulation receipt copy can be inspected offline and has no independent authentication or live status.

### Repeat the 3.5 browser checks

Run from `trade-space` with Node 24, Chrome, Playwright and its WebKit build. Use a new output directory under a private parent. When Playwright is installed separately, set `PLAYWRIGHT_ENTRY` to its absolute `index.mjs` path. The self-hosted run creates fresh stores and keys, takes its temporary ledger offline during execution and checks recovery of the original posting. With no `--out` argument it also removes its screenshots and copies on exit.

```sh
umask 077
CHECKS="$(mktemp -d)"
node web/test/decision-browser.mjs --out "$CHECKS/local"
```

To check a separately started operator, use the development test script against a new disposable `trade-3.5` service, including one running from an extracted build. Use the exact loopback origin and the two separate, absolute synthetic JSON key paths that match the configured reviewer and arbitrator. No service or ledger files are moved in this mode.

```sh
node web/test/decision-browser.mjs --origin "$ORIGIN" \
  --reviewer "$REVIEWER_KEY_FILE" --arbitrator "$ARBITRATOR_KEY_FILE" \
  --out "$CHECKS/external"
```

Each invocation uses both engines and creates two orders per engine. Only run this on a fresh test operator. Private screenshots include synthetic addresses. The runner reports stages without printing keys, addresses, records or paths. It signs in through the page and does not replace any responses.

* The buyer starts an invitation. Both approve revised terms with a reference file, then fund USD 102.00 on a USD 100.00 order. The test compares both plans and an unavailable quote. At events 39, 40, 41 and 109, the first view uses one recent page, one deal and one reference lookup. The browser downloads and checks version two. A separately interrupted reference read blocks acceptance while preserving pause. Older activity loads on demand.
* The buyer cites a message and a file, pauses payment and refers the order. The human cannot decide before the answer in this run. The answer unlocks one decision with both mandatory citations. A refund request requires a separate refusal by number before execution. The test checks initial focus, amounts and final consent at 1440, 390, 844 landscape and 320 pixels. The 60% seller share returns USD 40.80 to the buyer and USD 58.80 to the seller. Only funding and execution appear on the ledger copy. The read-only reviewer inspects the case after closure.
* A seller starts the second invitation, opens a case without a delivery, withdraws it and agrees with the buyer on a full refund. Neither journey uses an advance or a second review.

In Agreement, **Save receipt copy** exports confirmed postings with buyer and seller labels. No export is available during a pending posting. The SHA-256 digest includes the final line feed. Keep it separately. The runner passes the digest from the dialog to the CLI and verifies the downloaded bytes for both engines. To read the final synthetic copies again, use the same CLI or the one from the extracted build.

```sh
node cli.mjs show-receipts --input "$CHECKS/local/chrome-receipt.json"
node cli.mjs show-receipts --input "$CHECKS/local/webkit-receipt.json"
```

Use `--digest "$SAVED_DIGEST"` to compare with a previously retained value. The private copy has no live status or independent proof of payment. These checks exercise local functionality and browser viewports. They do not advance a clock, wait 72 hours or simulate live institutions. Use the separate storage and protocol suites for the exact cutoff, answer races and near-capacity intake.
