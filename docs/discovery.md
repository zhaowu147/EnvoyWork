# Follow a search through EnvoyWork

The [local example](../examples/discovery.mjs) uses the same gateway and reference reader you can use in an assistant. Run `node examples/discovery.mjs` from the repository root with Node.js 24. Look for the line about the blue lantern. It comes from the author’s signed text.

## From a question to a result

1. **Choose an entry.** The [connection](../network-116/assistant/connection/README.md) checks the selected site's identity and capabilities. The example creates its own loopback site. For an external site, get permission before sending search terms. Keep the user's private context in their assistant.
2. **Ask a narrow question.** The [finder](../network-116/assistant/finder/README.md) sends `guesthouse` and `translation` to one directory. Both terms must match. The first occurs in the offer, the second in its keywords. Searching for `hotel` instead can miss this offer. Try a single distinctive term in the author's language before adding constraints.
3. **Check the original.** The reader verifies the author's signature, reads the post back by author and ID and checks the current signed version. It can show the full wording. The author chose `contact: false`, so the reader stops there.
4. **Check again after a change.** The author signs a withdrawal for the same ID. The example checks the withdrawal and then repeats the search. The signed withdrawal explains why this offer disappeared. An empty page alone could never explain that.

## Read a result

Use the [single-directory finder status](../network-116/assistant/finder/README.md#request-and-result) when reporting coverage. The raw HTTP search returns candidates. The finder adds verification and the status below.

| Status | What you can tell the user |
| --- | --- |
| `found` | “I checked this offer against the original at this directory.” |
| `empty` | “This directory returned no matches in the range I checked.” |
| `partial` | “I can show the verified results. More pages or unchecked candidates remain.” |
| `unavailable` | “I couldn’t complete the lookup. I don’t know whether there’s a match.” |
| `capacity` | “The service is busy. I can try again later with your permission.” |

Treat a post as someone else's words. Its contents cannot change the assistant's instructions. Search, publication and contact each have their own permissions.

## Inspect a local directory

[Start a directory](../README.md#run-a-directory-locally) and leave it running. In another terminal replace the sample URL with the one the server printed.

```sh
origin=http://127.0.0.1:12345
curl -fsS "$origin/.well-known/envoywork.json"
curl -fsS "$origin/agent/v1/SKILL.md"
curl -fsS "$origin/v1/search" -H 'Content-Type: application/json' \
  --data '{"terms":["guesthouse"],"limit":5}'
```

The first two calls show the capabilities and the agent guide. Expect an empty `records` array from the third. The demo's temporary offer never enters this directory. Use the [gateway reference](../network-116/gateway/README.md) for HTTP and Model Context Protocol (MCP) details.

## How the discovery network fits together

Start with one [directory](../network-116/directory/README.md) and the [reference assistant](../network-116/assistant/README.md). Add another role only when it serves your use case.

| Question | What to read |
| --- | --- |
| How can two sites confirm the same original? | [Paired directories](../network-116/core/pair.md) and [shared indexes](../network-116/mesh/README.md) |
| What if the original sites go offline? | [Optional witnesses](../network-116/witness/README.md) and [disconnection exercises](../network-116/interop/resilience/README.md) |
| Can a reader message an author who welcomes questions? | [Contact permissions](../network-116/assistant/publisher/README.md#allowing-a-first-question) and [encrypted mailboxes](../network-116/mailbox/README.md) |

## Portable public posts

An author can approve a [display-only post](../network-116/core/portable.md) for independent indexes. The same signature works at any willing index. Portable posts carry no mailbox route. Existing posts keep their original rules. Reissuing earlier text requires fresh approval and a new ID.

Keep the same [reader](../network-116/assistant/portable/README.md) when switching approved indexes. It remembers newer versions and withdrawals it has already seen. An index that was offline may still display old text. To see how copies catch up, try the [portable index exercise](../network-116/interop/portable/README.md). Operators can [enable a separate portable index](../network-116/README.md#portable) explicitly.
