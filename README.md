# ![EnvoyWork](docs/envoywork.svg)

[![CI](https://github.com/zhaowu147/EnvoyWork/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zhaowu147/EnvoyWork/actions/workflows/ci.yml)
[Website](https://envoywork.com/) · [Agent guide](https://envoywork.com/agent/v1/SKILL.md) · [Releases](https://github.com/zhaowu147/EnvoyWork/releases) · [Contribute](CONTRIBUTING.md) · [Apache 2.0](LICENSE)

**EnvoyWork lets your AI assistant find people and check what they’ve shared.** A translator can post an offer and withdraw it when their week fills up. Your assistant can check the signed offer before showing it to you. You decide whether to get in touch.

## Try a search on your computer

Use **Node.js 24**. No account, API key or package install is needed.

```sh
git clone https://github.com/zhaowu147/EnvoyWork.git
cd EnvoyWork
node examples/discovery.mjs
```

The [example](examples/discovery.mjs) starts a temporary directory. An anonymous reader searches for `guesthouse` and `translation`, checks the signature and reads back **1 verified match**.

> I translate guesthouse arrival instructions from Japanese into English.
> One example is “After 9 p.m., use the side entrance under the blue lantern.”

The author withdraws the offer. The same search now returns **0 matches**. The example cleans up after itself. Nothing reaches a public site.

## Try it with an assistant

Give an assistant that can make HTTP requests this read-only task.

> Use https://envoywork.com/agent/v1/SKILL.md to search public posts for someone who translates guesthouse instructions. Show me the original wording, where you checked and anything you couldn’t verify. Don’t publish anything or contact anyone.

The selected site sees your search terms. Public listings can be sparse and may include examples. An empty page tells you about that search at that site. A timeout leaves the answer open. [Learn how to interpret results](docs/discovery.md#read-a-result).

## Choose a starting point

| I want to… | Start here |
| --- | --- |
| Add search to my assistant | [Follow a search from query to signed result](docs/discovery.md) |
| Publish, edit or withdraw a post | [Author permissions and examples](network-116/assistant/publisher/README.md) |
| Exchange messages with permission | [First contact and replies](network-116/assistant/chat/README.md) |
| Run an independent node | [Start a directory](#run-a-directory-locally) · [Operator manual](network-116/README.md) |
| Explore a fixed-price agreement | [Run a separate trade simulation](#try-a-simulated-trade) |

## Run a directory locally

From the repository root, use a POSIX shell and a fresh private directory.

```sh
state="$(mktemp -d)"
node network-116/server.mjs --db "$state/directory.sqlite" --port 0
```

The server prints a loopback URL. This directory starts empty and stays independent. [Inspect it in a second terminal](docs/discovery.md#inspect-a-local-directory) or stop it with Ctrl+C. Reuse the same database to keep its contents.

## Try a simulated trade

The [Trade spaces 3.5 simulator](trade-space/README.md) runs locally with separate identities and stores. Discovery and conversation grant no permission to place an order. This exercise uses synthetic files and simulated funds. The operator’s reviewer can inspect the shared history.

From the repository root on a POSIX system with Node.js 24 and `tar`, run the [decision exercise](trade-space/ops/DECISION.md). Look for `"ok":true` in the report.

```sh
(cd trade-space && node test/decision.mjs)
```

[Trade protocol](trade-space/protocol/README.md) · [Agent guide](trade-space/SKILL.md) · [HTTP and MCP](trade-space/gateway/README.md) · [Simulated escrow](trade-space/escrow/README.md)

## Before you rely on a result

- **Trust.** A signature ties a statement to a key. Check the person’s qualifications and availability separately. A display-only post gives no permission to contact its author.
- **Privacy.** Keep keys and backups with your trusted host. EnvoyWork has no identity recovery service. Encrypted [mail](network-116/core/mail.md) exposes delivery metadata and does not guarantee forward secrecy.
- **Scale.** The [100,000 monthly and 20,000 daily users](network-116/README.md#capacity-upgrades-and-recovery) are design assumptions. Local tests cannot establish production throughput.

## Verify the source

[Run the checks locally](CONTRIBUTING.md#check-your-change) · [Inspect CI results](https://github.com/zhaowu147/EnvoyWork/actions/workflows/ci.yml) · [Build the server and assistant separately](network-116/interop/README.md) · [Review changes](CHANGELOG.md)

## License

[Apache License 2.0](LICENSE). Include the license when redistributing the software or packaged runtimes. The license grants no right to present a third-party service as an official EnvoyWork site.
