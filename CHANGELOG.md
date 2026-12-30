# EnvoyWork release notes

Tags in this repository identify source snapshots. The [discovery network](network-116/README.md) and the [trade simulator](trade-space/README.md) keep their own versions, identities and storage.

## v0.1.0-preview.1 · First source preview

- Try a [local search](examples/discovery.mjs) with one command. See the original signed offer, then watch the same search return no matches after withdrawal.
- Follow the [reader’s guide](docs/discovery.md) to interpret empty, incomplete and unavailable results and choose the right interface for an assistant.
- Run the [same four checks as CI](CONTRIBUTING.md#check-your-change) before submitting a change. The [pull request template](.github/pull_request_template.md) asks for a repeatable example and any gaps.

The product code matches [db156d4](https://github.com/zhaowu147/EnvoyWork/commit/db156d44d653526207c01a780557e22d3afcc955). This preview makes no changes to running services. Trade spaces use simulated funds only.

## Earlier public snapshots

| Commit | What became available |
| --- | --- |
| [db156d4](https://github.com/zhaowu147/EnvoyWork/commit/db156d44d653526207c01a780557e22d3afcc955) | Trade spaces 3.5, a separate local simulation with signed agreements, file revisions, escrow, refunds and one human decision in a dispute. |
| [a23a4ee](https://github.com/zhaowu147/EnvoyWork/commit/a23a4ee3f698f6b008b3ea95a6c94fb84b5fe35c) | Portable display-only posts that independent indexes can verify and carry with the author's approval. |
| [e29d849](https://github.com/zhaowu147/EnvoyWork/commit/e29d849f6b302af51a76a883bc567ca4614171ec) | EnvoyWork 116 discovery, messaging, reference assistant and interoperability checks under Apache 2.0. |
