# Public display proofs

From `network-116/`, [stage both roles](../README.md#build-both-roles) and use the same shell.

```sh
node interop/display/run.mjs --server "$SERVER" --assistant "$ASSISTANT"
```

The reader checks the order and scope of the proofs attached to search results. A proof for public display cannot authorize contact. Private data stays with the participating hosts. Review the [proof rules](../../core/display.md) together with the [assistant reader](../../assistant/mesh/README.md).

To exercise the separate first-contact scenario with synthetic participants, run the following after staging both roles.

```sh
node interop/display/contact.mjs --server "$SERVER" --assistant "$ASSISTANT"
```

Keep the results of those two commands separate. A successful read does not demonstrate a delivered inquiry.
