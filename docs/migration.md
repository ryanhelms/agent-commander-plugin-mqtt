# MQTT installation and migration

## Choose the path for your installation

- **Fresh installation.** Install the exact signed tag, verify the publisher fingerprint from the [README](../README.md), consent to the staged digest, and set the page's local `bridge.json`.
- **Existing installation with granted MQTT tools.** Keep it in place. Version 1.0.0 provides the declarative page only. Commander refuses to replace an installation when an existing grant's tool, version or settings would no longer be served. Consent to the release leaves the old installation and those grants in place if this check fails.
- **Existing installation pinned to a different repository or key.** Keep it in place until an owner rehearses a compatible replacement. Commander checks both pins before staging. A local install also cannot replace an existing signed installation.

The public field test records grants for `broker_status`, `list_sources`, `list_topics` and `read_messages`, all read tools granted to one checkout. Each grant's `bridge_url` setting reached the plugin in the tool call's `_meta`. Establishing a compatible replacement still requires the authentic legacy manifest, frozen MCP input schemas, tool results and grant-filter rules. [Commander PR #159 field test](https://github.com/ryanhelms/agent-commander/pull/159)

## Rehearse a publisher migration

Use this procedure only after the target release has passed legacy compatibility checks. Version 1.0.0 is suitable for a fresh install. To retain old grants, wait for a release that serves them.

1. Use `agentctl plugin list` to record the old version, source repository, exact tag and publisher fingerprint. Privately inventory the `adag.mqtt.*` entries under each checkout in the state directory's `tool-grants.json`, including their version and complete settings. Keep these inventories local because they may include bridge addresses and project paths.
2. Stop the cockpit, service and active runs using the affected installation. Take a private, restorable snapshot of the Commander state directory. Include the complete `plugins/adag.mqtt/` directory, the install record, grant file and any applicable staged state. Retain the original signed release or local package. Confirm the desired checkout paths still exist.
3. Rehearse in disposable state. Verify that the target serves the exact old tool versions, accepts each saved settings object, uses each grant's bridge address and topic scope, and matches the prior read-only tool behavior. Verify the signed release and its independently published fingerprint. If any grant cannot be replayed with its original scope, stop before removing the live installation.
4. Have the owner explicitly authorize the cutover and review the saved grant inventory. `agentctl plugin remove adag.mqtt` withdraws its grants and deletes plugin data. The owner removes only after verifying the snapshot, then installs the exact target tag, checks the staged fingerprint and digest, and consents to the new publisher. Use the normal install path so Commander records the new trust decision.
5. Restore the backed-up plugin data directory with its private permissions and set the page's bridge address as described in the README. Reapply each approved tool grant with `agentctl plugin grant TOOL@VERSION --project PATH --settings JSON`; omit `--settings` for a grant that originally had none. Review the restored grants against the inventory, start Commander, and verify the contributed page and tools. Keep the snapshot until all checks pass. If the cutover fails, keep Commander stopped and use the complete pre-cutover snapshot to recover the original installation and grants together.

## Disposable checks

Run with the Commander build under test and Node and `tar` on PATH.

```sh
AGENTCTL=/path/to/agentctl node scripts/check-cutover.mjs
```

The check registers all four tool names in a synthetic legacy fixture with throwaway keys and disposable state. It uses an empty `bridge_url` as a grant placeholder and verifies that the page-only install preserves the old install, grant file and plugin data on refusal. It separately tests a different repository pin, a different key pin, and a successful clean signed install. Actual legacy tool compatibility, including how the tools handle `_meta`, remains gated on the authentic contracts.
