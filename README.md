# MQTT for Agent Commander

The MQTT place shows broker figures, a topic tree, recent and live messages, and a payload inspector. Choose a topic to see messages for that branch, select a message to inspect it, or pause the list while you read. The plugin reads from a bridge you operate.

## Install and connect

Requires Node.js 22 or newer on Agent Commander's service PATH and a Commander version that supports declarative plugin pages.

```sh
agentctl plugin install ryanhelms/agent-commander-plugin-mqtt@v1.0.1
```

Check the publisher fingerprint and use the consent command printed by `agentctl`.

```text
sha256:24b0548a216ba118934455df024a91d8baf9a0a627ac0605173f164b1bdf2264
```

In your Commander state directory, create `plugins/adag.mqtt/data/bridge.json` with owner-only read and write permissions. The file contains one connection setting.

```json
{"bridge_url":"http://<bridge-host>:<port>"}
```

Replace the placeholder with your bridge's origin. The setting accepts HTTP or HTTPS with standard certificate verification. Use an origin without URL credentials, a path, query or fragment. Open the contributed **MQTT** place. After changing the address, press **Try again** to reload the file. The file lives in the plugin data directory and is kept across updates. Commander passes this directory to the plugin as `AGENT_COMMANDER_PLUGIN_DATA`.

The local plugin process makes outbound requests to the origin you configure. A handoff from the built-in panel requires setting this file even if the previous panel had a project grant with a bridge address. Use a trusted bridge, as anyone who can view the page can see the topic names and message payloads returned by the bridge.

## Existing MQTT installations

Versions 1.0.0 and 1.0.1 provide the declarative page. The 1.1.0 candidate also restores the read-only tools `broker_status@1`, `list_sources@1`, `list_topics@1` and `read_messages@1` under `adag.mqtt`. For a published compatible release, follow the [migration and cutover checks](docs/migration.md).

Each tool reads its project grant settings from `agentcommander/settings`. The bridge address comes from the grant's optional `bridge_url`, then `MQTT_BRIDGE_URL` on the Commander service, then the legacy local bridge. Scoped tools accept HTTP loopback or tailnet origins with an explicit port. The optional `topics` list restricts source, topic and message results as in the legacy tools. An omitted or empty list allows every topic. The owner-facing panel reads its own `bridge.json`.

## Bridge contract

| Read | Response |
| --- | --- |
| `GET /api/status` | JSON object with broker counters such as `uptime_seconds`, `clients_connected`, `subscriptions`, `messages_received`, `messages_sent`, `retained`, `topics`, `messages_recorded` and `topics_dropped`. |
| `GET /api/sources` | JSON object with a `sources` array of mirrored brokers and their connection state. |
| `GET /api/topics` | JSON object with a `topics` array of objects containing `topic` and `count`. |
| `GET /api/messages?limit=100` | JSON object with a `messages` array. |
| `GET /api/stream` | Server-Sent Events. Each JSON `data:` frame carries a message or a broker status object. The connection is retried after 20 seconds of silence. |

Messages use integer `seq`, string `topic`, and optional `time` (RFC 3339), `payload`, `encoding` (`utf8` or `base64`), `size`, `truncated`, `qos`, `retain` and `client`. Message snapshots and streams accept a URL-encoded `filter` query for a selected branch, using MQTT `path/#` semantics. Status frames with updated recording counts trigger a topic refresh.

The plugin holds up to 100 visible and 100 paused messages in memory. The page displays a bounded subset of very large topic trees and message lists, and marks shortened payloads. Closing the page stops its bridge traffic. The bridge continues to own message recording and administration.

## Development and release

```sh
node --test
agentctl plugin conformance --press plugin
```

The acceptance test starts a synthetic bridge on a disposable loopback port and launches the plugin with a temporary data directory.

The protocol skeleton and release workflow come from the [public MIT-licensed Commander plugin template](https://github.com/ryanhelms/agent-commander-plugin-template/tree/811445e4451c4cdccd3321b6d5ab49b7ecdc375c). The workflow signs and publishes the runtime directory when a tag matches the manifest version. Keep the Ed25519 key outside the checkout and set the repository Actions secret `PLUGIN_SIGNING_KEY` from that file. Reuse the publisher key for updates.

```sh
GITHUB_REPOSITORY=ryanhelms/agent-commander-plugin-mqtt GITHUB_REF_NAME=v1.0.0 \
PLUGIN_SIGNING_KEY_FILE="$KEYFILE" node scripts/release.mjs
```

Only `plugin/` ships in the archive. The release also includes `plugin-release.json`, its signature, and `publisher.pem`. To verify the published assets with Commander's release checks, install the exact tag in a disposable Commander home, compare the staged fingerprint, and consent with the staged digest.

[MIT license](LICENSE)
