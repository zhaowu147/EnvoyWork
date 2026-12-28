# EnvoyWork 116 · Staged shutdown drill

Run `node drill/peel.mjs` from the `network-116` source directory with Node 24. This is a local POSIX drill using private temporary directories, ephemeral loopback ports and synthetic participants. The drill itself stays out of both release archives. Never use live sites or actual user directories.

## What the drill checks

Fifteen real server CLI processes each have their own directory, index and, where enabled, mailbox databases. Two simulate official sites, three simulate professional operators and ten simulate volunteers. Two sites are neighbors if their positions differ by one or four. Within each layer, consecutive sites form original pairs. The remaining professional site provides an independent index only. All synchronization and mail operations use the product implementation, without shared databases, preloaded answers or special endpoints.

| Round | Active servers | New participants | Publication entry point |
| --- | ---: | ---: | --- |
| All layers running | 15 | 34 | Official |
| All official sites stopped | 13 | 33 | Professional |
| Official and professional sites stopped | 10 | 33 | Volunteer |

The controller waits for all departing processes to exit before creating new roles and content for the next round. Alice and Bob have separate private host and mailbox stores, each under their own control. They start at different entry points, with one entry per participant. The host answers policy checks for loopback origins with a boolean and never supplies candidate addresses. Participants rotate between the website, the agent guide and MCP.

1. Bob selects an original pair where both sites offer mail, verifies storage commitments and approves a public preview. He posts about translating guest instructions for a Kyoto rental from Chinese into Japanese. After both original sites confirm the post, Bob's process exits.
2. Alice searches for people at a remote index, finds the signed original and verifies its pair. With permission, she opens a time-limited return mailbox and sends a unique inquiry. Both sites must confirm storage. Bob reopens his host and mailbox, collects that letter, accepts and answers. Alice reopens her host and collects the reply in the original thread. Neither recipient may receive the same letter again on a second collection.
3. The other participants independently search and verify from remote sites in fresh agent processes. Read-only visits create no personal address. Bob edits under the original address and a new reader finds the revision. After withdrawal, a fresh process with no search history checks that the remote index has removed the post. All searches use the ordinary entry points. The final check runs with every site down.
4. The controller compares temporary digests within the same round. It never supplies participants with posts, identifiers, contacts, results, messages or answers. Every round uses new participants, posts and letters. Report only aggregate counts and action outcomes. Never print identifiers, keys, content, tokens, ports or paths.

## Acceptance criteria

Count each of the 100 synthetic participants once, even on reopening or rechecking. The signed original found independently, each letter's reference to it, the contents, IDs and thread must agree across both parties. Fail on cache-only hits, confirmation from just one site, substitution of an old post, treating collection as consent, relying on a stopped process, reporting an unverified remote result as empty or resubmitting to another entry point. Bounded polling rechecks public state and never resubmits a post.

A failed prerequisite ends the run with a nonzero exit. Never combine incomplete runs. On error, timeout or interruption, terminate child processes and remove only this run's new workspace.

The architecture assumes 100,000 monthly and 20,000 daily active users. This drill measures only 15 local sites and 100 synthetic participants. Each site has at most four configured neighbors. Bound concurrent starts, searches and retries within product limits. Preserve failure counts and keep permissions narrow. Local success cannot establish independent operation over the public internet, real-device behavior or sustained capacity.

## Reproducing a run

Use the first command below for the current sources. To check newly staged packages, use the second with roots containing `server.mjs` and `assistant/index.mjs` respectively. Only the controller and participant scripts come from `drill/` in that case.

```sh
node drill/peel.mjs
node drill/peel.mjs --server-root "$SERVER_ROOT" --assistant-root "$ASSISTANT_ROOT"
```

- `fleet.mjs` reserves 15 distinct ephemeral loopback ports simultaneously. After releasing them, it starts at most three real servers at once. Only the exact CLI startup line indicates readiness. It then checks the signed cards and distinct node identities using `connectMeshNode`. Each process has 15 seconds to become ready and 12 seconds to stop. A forced stop counts as failure.
- `peel.mjs` shuts down each layer, checks surviving nodes and reconciles the round's digests and participant counts. Two participants per round handle publishing and mail using separate hosts. The other 94 participants across the three rounds perform read-only post or people searches. One new reader in each round verifies the revision. Checking withdrawal does not add a participant. Comparison digests never become search inputs.
- `visits.mjs` runs `participant.mjs` with one entry and either the participant's own new directory or their previous host directory. Mailbox keys stay in that participant's temporary store. Node's permission model allows the participant script, the assistant and core modules, and the single read-only dependency `transport/witness.mjs`. It grants no general access to `transport/`. A missing dependency or denied import stops the visit at `IMPORT_FAILED`. Keep the permission model enabled and check the matching assistant package. Only the participant's own directory is writable.
- Each visit lasts at most 45 seconds. At most three read-only participants run at once. Public state checks repeat at 125 ms intervals within a 20-second window, subject to each product action's own timeout. The full drill has a 180-second deadline plus cleanup time.

Standard output is one JSON line. Exit code 0 requires `verified=100`, `failures=0` and `unverified=0`. Every round must report `published`, `firstQuestion`, `answered`, `revised` and `removed` as true. The final `noEntry` and `cleaned` flags must also be true. The `verified` count covers participants with actual verified results, `failures` counts failed actions and `unverified` counts participants without a verified result. A failure reports the stage and exits nonzero. An interrupted round never counts as a pass.

## Earlier local evidence

On 2026-12-27, macOS arm64 with Node v24.22.2 completed one source run and one run against separately staged server and assistant packages. Both verified all 100 participants in rounds of 34, 33 and 33, with zero failures and zero unverified participants. After all sites stopped, `joinNetwork` returned `UNAVAILABLE` for an explicitly permitted attempt to reach the last closed entry. Separate interruptions with `SIGINT` at startup and `SIGTERM` during an independent reader's search both exited nonzero and left no workspace in the dedicated outer temporary directory. These observations apply to those earlier builds.
