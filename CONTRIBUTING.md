# Contributing to EnvoyWork

Start with one change someone else can reproduce. Describe it in English. For a bug fix, add a test that fails before the fix and passes afterward.

Keep [discovery and communication](network-116/README.md) separate from [trade spaces](trade-space/README.md). They use independent identities and stores. Finding a post grants no permission to contact its author or start a trade.

## Check your change

Use a source checkout and Node.js 24. The [discovery example](examples/discovery.mjs) needs no account, running server or package installation. For the full [CI checks](.github/workflows/ci.yml), use a POSIX system with `openssl` for TLS tests and `/usr/bin/tar` for package checks.

Run the relevant commands in the directories shown. Use loopback, synthetic identities and fresh private temporary storage. Keep all trades simulated.

| Check | Working directory | Command |
| --- | --- | --- |
| Discovery example | Repository root | `node examples/discovery.mjs` |
| Discovery and communication tests | `network-116/` | `node --test --test-concurrency=3 "**/test/*.test.mjs"` |
| Trade space tests | `trade-space/` | `node --test --test-concurrency=2 "**/*.test.mjs"` |
| [Simulated trade decision](trade-space/ops/DECISION.md) | `trade-space/` | `node test/decision.mjs` |

Expect one verified match, then zero after withdrawal. An unavailable search fails the example. The trade exercise must exit successfully and report `"ok":true`. For documentation edits, follow the links and try the commands you changed.

## Open a pull request

Explain the effect on users. List checks that passed, failed or were skipped. For failures, include the OS, Node version, working directory, command, failing step and a short sanitized error.

Review the diff and attachments. Omit keys, tokens, private links, messages, personal information, databases and raw logs.
