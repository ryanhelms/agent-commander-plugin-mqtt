# MQTT installation and migration

## Choose the path for your installation

- **Fresh installation.** Install a published signed tag, verify the publisher fingerprint from the [README](../README.md), consent to the staged digest, and configure the page as described below.
- **Legacy local install.** The historical installation command was `agentctl plugin install plugin`. Check the installed record with `agentctl plugin list`. If it has no signed source, use the in-place upgrade once a compatible signed release is published and verified. Versions 1.0.0 and 1.0.1 provide the page only, so Commander refuses them when the installed plugin has legacy tool grants.
- **Signed install from this publisher.** Use the normal signed update path. If Commander requests additional consent for the restored `MQTT_BRIDGE_URL` environment setting, review the capabilities and consent to the staged digest.
- **Signed install pinned to a different repository or key.** Retain it until the owner rehearses the explicit publisher migration below. Commander checks both pins before staging.

The four historical read tools are `broker_status`, `list_sources`, `list_topics` and `read_messages`. The 1.1.0 candidate registers each at tool version 1 and retains both optional grant settings, `bridge_url` and `topics`. Commander passes grant settings to the tool call in `_meta`. [Commander PR #159 field test](https://github.com/ryanhelms/agent-commander/pull/159)

## Upgrade a legacy local install in place

1. Privately inventory `adag.mqtt.*` in the Commander state directory's `tool-grants.json`. Record each checkout, tool version and settings object. Stop active runs and take a restorable snapshot of the Commander state with the cockpit and service stopped. Keep the original local package and the private `plugins/adag.mqtt/data/` directory.
2. Stage the exact compatible signed tag with `agentctl plugin install`. Check the independently published publisher fingerprint and review the staged capabilities and digest. The first signed install needs owner consent even when it preserves all existing grants.
3. Use the consent command from staging. The in-place install retains the grants and plugin data. Check the installed source and version, verify the saved settings and tool registrations, and exercise scoped calls from each target checkout with the service running.

## Configure the declarative page

The panel connects using `plugins/adag.mqtt/data/bridge.json`, a private file in Commander state. The owner chooses the origin to display, using the currently configured page, an existing address the owner recognizes, or the broker the owner intends to use. If projects use different bridges, or an existing page setting conflicts with the proposed address, have the owner choose explicitly before writing or replacing the file. Open the contributed MQTT place and confirm its figures and live feed.

Project grants continue to control each tool's bridge and topic scope. The panel reads its owner-selected configuration, independently of any checkout. Use the [README](../README.md) for the file format.

## Rehearse a different-publisher migration

1. Record the old version, source repository, exact tag and publisher fingerprint with `agentctl plugin list`. Privately inventory the `adag.mqtt.*` grants and verify the project paths.
2. With the cockpit, service and active runs stopped, take a private, restorable snapshot of the complete Commander state. Retain the original release or package.
3. Rehearse in disposable state. Verify the target serves every saved tool version, accepts each settings object and preserves grant-scoped behavior. Check the target release signature and independently published fingerprint. Stop before changing the live installation if any grant cannot be replayed.
4. Have the owner explicitly authorize the cutover. `agentctl plugin remove adag.mqtt` withdraws the grants and deletes plugin data. After verifying the snapshot, remove the old installation, install the exact target tag and have the owner review and consent to the new publisher and staged digest.
5. Restore plugin data with private permissions and replay each approved grant using `agentctl plugin grant TOOL@VERSION --project PATH --settings JSON`. Omit `--settings` for an originally bare grant. Compare the result with the inventory, then verify scoped tool calls and the page. If anything fails, stop Commander and restore the complete pre-cutover snapshot to recover the old installation and grants together.

## Disposable checks

Run with the Commander CLI under test and Node, Git and `tar` on PATH. The checkout must include the `v1.0.1` tag for the page-only control.

```sh
AGENTCTL=/path/to/agentctl node scripts/check-cutover.mjs
```

The script signs local packages with throwaway keys. It checks that the old page-only version rejects existing legacy grants, that the candidate upgrades a synthetic local install after explicit consent, and that grant and plugin data bytes survive. It also checks different repository and publisher pins, a same-publisher page update, and a clean signed install.

For an additional check against the historical runtime, set `MQTT_LEGACY_PLUGIN` to an owner-authorized, independently source-built 0.2.0 package outside this public checkout. This checks the installed tool input schemas against the genuine fixture and repeats the grant-preserving cutover. `node --test` separately exercises all four read tools and the page against disposable loopback bridges.
