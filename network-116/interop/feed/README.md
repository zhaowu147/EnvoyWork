# Withdrawals and missed updates

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/feed/run.mjs --server "$SERVER" --assistant "$ASSISTANT"
```

Use the isolated feed scenario to check what the index can still display when only one original has learned of a withdrawal. It exercises independent progress tracking and recovery after a missing update. A later successful lookup must not silently erase evidence of an earlier conflict.

Inspect the [feed format](../../core/feed.md), [replica](../../sync/feed-replica.md) and [witness endpoint](../../witness/feed-http.md) before interpreting progress. Continuity of the feed and authorization to display a record are separate checks. The test creates its own state. Never truncate an operator's feed to exercise recovery.
