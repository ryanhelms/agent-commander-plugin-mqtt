# Pattern decisions

## MQTT overview (Commander #304)

The plugin uses a declarative page and a single subscription while the page is open. Direct HTTP reads seed broker figures, the topic tree and the latest messages. Server-Sent Events update the same in-memory state, and one coalesced notification per changed source keeps the app within its per-source budget. Declarative topic selection sends a command that reconnects with the selected filter. Pause holds live arrivals in a bounded buffer.

This uses the direct approach in Commander's declarative page design. The required views fit the host components, so the plugin needs no custom web panel, client MQTT implementation or additional message router. Commander's renderer determines the layout and supplies tree expansion. The bridge's source administration and publishing stay in its existing interface. The inspector displays formatted JSON, text or Base64 in the same host component.

Implemented in [the page server](../plugin/server.mjs), [bridge transport](../plugin/bridge.mjs) and [data model](../plugin/model.mjs). [Disposable bridge acceptance](../test/acceptance.test.mjs) exercises the snapshots, event stream and page commands.
