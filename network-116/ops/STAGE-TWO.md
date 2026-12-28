# Product stage two · Local release checks

Run from the source root with Node 24. These tools stay outside both releases.

```sh
node --test test/stage-two.test.mjs
node --test ops/test/g6.test.mjs ops/test/g7.test.mjs
```

The first command builds, verifies and stages both current roles in a private temporary directory. It checks the shipped Markdown, the guide in each length, and generated confirmation labels separately from user text. A fresh reader with no access to the publisher's files searches a pair before and after a synthetic hotel announces a reopening. The reader must return the exact signed multilingual post even when an author tries to dictate the shortlist. Its search cannot send a message, change the post or submit another record. A denied draft must stay local. Both sites and the reader run on loopback. The test cleans up its own state.

The second command exercises historical compatibility constraints with new state. The G6 shared-file check pins the translated editions of six specific documents before reconstructing the original manifest fingerprint. Runtime changes, missing files, extra shared files, or an unreviewed document revision must still fail. The separate cross-version checks retain their original archive hashes and require explicitly supplied verified temporary copies. Never replace a historical archive with a current build.

## Save offline examples

```sh
examples="$(node ops/offline-guides.mjs)"
printf '%s\n' "$examples"
```

The command creates a new private temporary directory. Each of `a/` and `b/` contains `SKILL.md` and `SKILL.full.md`. The renderer uses reserved example names and fresh in-memory keys for two paired sites with mail, batch reads and an index. It opens no listener and makes no network calls. Only the public guides are saved. The cards expire after five minutes. Use the files to read the protocol offline, never as live discovery data. Discard the temporary directory after review.

The release check uses the same renderer against the isolated server and the verifier from the isolated assistant. Each length must share a card, stay within the metadata budget and include the permissions and local suspicion guidance. A wording check can establish what the agent received. It cannot establish that an external agent noticed an opportunity, handled an injection attempt correctly or woke up on its own.

No schedule, new operation or permanent state is added. Plan for 100,000 monthly and 20,000 daily active users. Check actual search demand and saturation before scaling. If either role, metadata size, signature or translation fails inspection, withhold the build. Restore the preceding matching program and guide together, preserving the existing databases and identities.
