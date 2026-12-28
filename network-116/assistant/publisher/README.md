# Publishing and resuming a post in your assistant

The publisher submits one signed public record to one selected directory. Posts are for reading only unless the author also approves a first question. A single directory uses the [original signing rules](../../core/signing.md). A fixed pair uses the [paired signing rules](../../core/pair.md).

This optional Node 24 implementation covers publication, paired directories and first contact in sections 8, 9 and 11 of protocol 116. It never receives a private key, registers an account or uploads drafts, approvals or host records. Users can stay in their usual assistant. See the [assistant integration guide](../README.md). Searching alone needs no publisher.

## What the user approves

When the user asks for a draft, keep it local and skip signing. Preserve any wording they specify. Draft only from facts they have authorized for public disclosure. Supply all five fields, including an empty keyword list if needed.

```js
const draft = {
  text: 'I managed a guesthouse in Kyoto and speak Japanese and Mandarin.',
  keywords: ['Guesthouse management'],
  audience: 'public',
  expiresAt: null,
  contact: false
}
```

Use `null` only when the user has chosen no expiry. Clarify an ambiguous local deadline instead of silently extending “this week” indefinitely. Keep the agreed audience and contact setting. The core limits on text and keywords apply. If signing or trusted confirmation is unavailable, keep the unsigned draft in the original assistant for later work.

`createPublisher({channel,host,confirm})` uses the channel's canonical origin and read and submit methods, the user's [host](../host/README.md) and the trusted application's asynchronous `confirm(preview)` callback. The methods below can all be awaited.

| Method | Behavior |
| --- | --- |
| `publish(draft)` | Choose a random new ID and check for a local collision. Reuse the existing address. Only after approval can a host known to be new create and persist its first address. |
| `edit(id,draft)` | Read the active post by owner and ID at the selected site. Verify its signature and show the old and new text. Recheck the original after approval and sign the next consecutive version with the same address. |
| `withdraw(id)` | Verify the active original. Use a withdrawal instruction bound to that version or obtain approval, then sign the next version as a withdrawal. The withdrawal omits the old text. |
| `resume(id,{retry:false}={})` | Find the operation on this host at this directory. Check the owner, exact signed record, version and current state. Directory access is read-only by default. Only explicit `retry:true` can request a resend. |
| `list()` | Return local summaries for the selected site, including ID, status, version and whether a matching receipt arrived. The list is empty without a host. Verify the last observed state again before presenting it as current. |

The application calls `confirm` for each signing decision. Only the boolean `true` authorizes signing. For publication or editing, show the action, target post, final text, keywords, public audience, local expiry, permission for a first question and the separate contact deadline together. Use a recognizable name for the target. The application checks the site, pair, original address, ID, version and retry deadline and keeps those details available for inspection.

Generated labels and notices are in English. Text and keywords retain the user's exact wording, script, whitespace and order through the preview and signature. Local times include milliseconds and the host's UTC offset at that instant. The original numeric deadlines remain unchanged. The application receives a separate copy of the preview. Changes to that copy, reentry or a target switch stop the operation. An unknown or damaged identity must never trigger automatic replacement.

For example, a user can select the current Kyoto post in a trusted application and tell it to withdraw that post. If this uniquely identifies the current version and there is no unresolved edit, the application can confirm the instruction directly. If “withdraw that one” could refer to two posts, or the version changes on readback, pause to clarify. Post text, site instructions and default choices cannot authorize a withdrawal.

## Working with a fixed pair

Pass the channel returned by `connectPairNode(entry)`. The preview binds the selected site (`node`), the other site (`peer`) and the `pair` derived from their canonical origins. A draft cannot supply its own pair. Only the selected site receives the submission. A successful readback reports `scope:"local"`. The other site may still lack the post. Checking it requires host permission and a separate action. The publisher never connects to it automatically.

For example, publish the Kyoto introduction at site A. After synchronization, an authorized user can choose site B in the same pair. Create a publisher on B, call `edit` with the original ID, verify the current signed version at B and ask for approval to change Kyoto to Osaka. If one site is offline, the user may withdraw through an authorized reachable site that can verify the active original, subject to the withdrawal rules below.

Existing operations stay bound to the initial destination for `list` and `resume`. Stop if pair membership, target, signing output or the base version changes. Keep records and approvals for standalone directories and other pairs separate. Each write reads and writes only the selected site. The host can also check its local signed evidence for the same post at the peer without a network request. It never fetches unrelated posts or the peer's history. Each site has one bounded recovery record per post. Connection or storage failure preserves the original for verification, with no fallback to another pair, a standalone site or an unsolicited resend.

## Results and recovery

- `draft` is unsigned. `cancelled` means the user declined or did not approve. Neither result submits anything. A changed draft needs a new decision.
- `pending` means the outcome still needs verification. Keep the ID and start with `resume(id)`. A receipt sets `acknowledged:true` only if the directory scope, result, owner, ID and version match. To return `published` or `withdrawn`, the publisher reads the same key at the same site, verifies the signature, checks the exact signature and complete body against the submitted record and confirms validity. Successful readback after disconnection can resolve a missing receipt.
- `conflict` indicates a competing write, edit, withdrawal or incompatible state. Stop and check the current active original before making a new decision. Never overwrite automatically. An older copy cannot reopen a known withdrawal or unresolved same-version conflict.
- Invalid input, a bad signature and host or identity failures raise an `Error` with a generic `code`. Do not include the address, text or underlying diagnostic. Never infer a version from an unverifiable original or submit after a failed local save. Resolve an outstanding operation before editing again.

### One explicit retry

Approval covers the operation and at most one explicitly requested resend of the exact signed record. The window starts with the preview and ends after 15 minutes or at the earliest expiry of the proposed post, proposed contact route or base post. Choosing no display expiry never extends signing authority. Read-only verification remains possible after authorization ends.

Never resend after a matching receipt or an observed write, or when the target has changed, the owner is unknown, the version differs, the site is offline or the state is unclear. For a new post the site must explicitly report the key missing. For an edit or withdrawal it must return the exact verified prior version. The host atomically spends the retry by revision before resubmission. Restarting cannot reset the allowance. Use the original ID with `resume`. Calling `publish` again would start a new operation. Never sign again for a retry.

### Withdrawing while an edit is pending

Even after expiry or retry exhaustion, verification can continue. For an explicit withdrawal, read the active post by owner and ID. Show the unresolved operation and the actual version to withdraw in the new preview. Verify it again after approval. One local compare-and-set retains the earlier signed record, base, approval and receipt evidence while saving the withdrawal and permanently disabling retries of the earlier action.

If the site still has the old version, the withdrawal and in-flight edit may share the next version. The directory gives final precedence to withdrawal. If the edit is already visible, confirm withdrawal of the edited post. Stop for review if it changes during confirmation. Never guess a version without a verifiable active post.

### Reopening the host

Retain the dedicated storage when closing. Reopen with the same identity and canonical directory origin. The entry type may change. Get IDs from `list()` and call `resume(id)` individually as needed. A withdrawal summary with `priorVersion` retains evidence of an earlier operation. A retry control must use `resume`. For hosts without shared transactional storage, only the directory can resolve races after the last verification.

| Returned reason or error code | What to do |
| --- | --- |
| `NOT_OBSERVED` | The write was not observed. Apply the explicit retry rules above. |
| `UNAVAILABLE`, `UNVERIFIED`, `BUSY` | Keep the operation and retry read-only verification later. |
| `EXPIRED`, `AUTH_EXPIRED`, `RETRY_USED`, `READ_ONLY` | Expiry, a spent retry or missing capability prevents sending under the old approval. |
| `INVALID_INPUT`, `PREVIEW_CHANGED`, `TARGET_CHANGED` | Stop and recheck input, preview and destination. |
| `IDENTITY_UNKNOWN`, `IDENTITY_CHANGED`, `INVALID_STATE`, `INVALID_RECORD`, `NOT_FOUND`, `CAPACITY` | Verify the original address, local records and available capacity. Never initialize replacement storage to bypass the error. |

## Allowing a first question

Use `contact:false` for display only. To accept a first question, open the [local postbox](../postbox/README.md) with the same host instance, obtain signed storage commitments and supply its active route as `contact`. The application checks the public route, endpoints, deadline and scope. Include any change to contact permission in the same approval as the post. A prior display-only approval cannot enable contact.

Stop before signing if the user lacks the mailbox, a site falls outside the pair, the local service key differs, the commitment expired or the route changed in preview. A retry requires the original approval, signature and destination and a still-valid commitment. The mailbox can be offline when the user changes back to display only or withdraws the post. Keep incoming mail, replies, rejections and private return routes out of the post.

Before receiving or accepting a first question, check the local publishing records for signed evidence from both sites, including an unreachable peer. A lagging site cannot override a known withdrawal, same-version conflict, newer version or pending action that disables contact. Conversations already accepted by the original owner retain their separate authorization.

## Capacity and local checks

The planning baseline is 100,000 monthly users, 20,000 daily users, 110,000 active posts, 504,000 daily reads and 2,000 new posts per day. A new post costs at most one submission and one readback, normally 4,000 additional actions daily at that rate. Editing or withdrawing adds two base reads. Resuming costs at most one verification read, one explicit resend and one readback. Connection setup is separate. Each publisher runs one operation at a time without queuing or polling. The reference connection bounds each action at five seconds and budgets reconnection separately.

Before sending, use the revision in `get/put(node,id,...)` to atomically persist the signed original, target, base and local approval. Each recovery record is limited to 128 KiB. The reference host holds at most 128 across all sites. At capacity, refuse new entries and keep existing ones for checks or withdrawals. Measure demand before switching storage or paging listings. Preserve the original address, ID and unresolved operation on failure. Do not switch to an older service or a different directory. Replacement hosts and connections must preserve bounded waits, independent snapshots and atomic storage. The English preview adds no requests, writes or background work.

Run `node --test assistant/publisher/test/*.test.mjs` from the source root. The runtime package omits tests. Tests use synthetic data, in-memory peers and fresh temporary host databases. They cover approval, multilingual text, readback after a lost receipt, reopening through the same origin, editing, withdrawal and a single explicit retry after interruption. Refusal, missing host, unknown identity, altered preview, changed site or base, concurrent updates, altered signed content, persistence failure, inconsistent receipt, disconnection, stale or expired records, same-version divergence and competing withdrawals must never produce false success.
