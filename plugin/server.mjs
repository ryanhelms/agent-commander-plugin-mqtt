// JSON-RPC over stdio, based on the public Agent Commander plugin template.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { follow, readBridgeURL, snapshot } from "./bridge.mjs";
import { callTool, preserveInteger, toolDefinitions, wireJSON } from "./tools.mjs";
import { branchMatches, broker, events, figures, HISTORY_LIMIT, inspector, merge, message, topicTree } from "./model.mjs";

const manifest = JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8"));
const ID = manifest.id;
const PAGE = `${ID}.overview`;
const SOURCES = Object.fromEntries(["figures", "traffic", "recorder", "topics", "events", "inspector", "feed"]
  .map((name) => [name, `${ID}.${name}`]));
const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

let opened = false;
let connection;
let origin;
let link = "unconfigured";
let status = null;
let topics = topicTree([]);
let path = null;
let topicID = "all";
let messages = [];
let held = [];
let selected = null;
let paused = false;
let flushTimer;
const published = new Map();

function send(message) {
  process.stdout.write(wireJSON({ jsonrpc: "2.0", ...message }) + "\n");
}

function feed() {
  if (link === "unconfigured") return { detail: "Configure bridge.json to connect to an MQTT bridge." };
  if (link === "invalid") return { detail: "Check bridge.json for a valid bridge URL.", tone: "failure" };
  if (link === "offline") return { detail: status
    ? "Bridge offline. Showing the last snapshot while reconnecting."
    : "Bridge offline. Retrying automatically.", tone: "failure" };
  if (link === "connecting") return { detail: "Reading the MQTT bridge…" };

  const description = paused ? `Paused · ${held.length} buffered` : "Live";
  const filter = path === null ? "All topics" : (path.slice(0, 120) || "(empty level)");
  const limit = topics.truncated ? " · Topic tree limited" : "";
  return { detail: `${description} · ${filter}${limit}`, tone: paused ? "attention" : "working" };
}

function values() {
  const strips = figures(status, link);
  return {
    [SOURCES.figures]: strips.connection,
    [SOURCES.traffic]: strips.traffic,
    [SOURCES.recorder]: strips.recorder,
    [SOURCES.topics]: { nodes: topics.nodes, selection: topicID },
    [SOURCES.events]: events(messages, selected),
    [SOURCES.inspector]: inspector(messages.find((item) => String(item.seq) === selected)),
    [SOURCES.feed]: { ...feed(), value: paused },
  };
}

function publishSoon() {
  if (!opened || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    for (const [source, value] of Object.entries(values())) {
      const params = { source, value };
      const encoded = JSON.stringify(params);
      if (Buffer.byteLength(encoded) > 64 * 1024 || published.get(source) === encoded) continue;
      published.set(source, encoded);
      send({ method: "agentcommander/page/data", params });
    }
  }, 200);
}

function tree() {
  return {
    title: "MQTT",
    nodes: [
      { kind: "page_header", kicker: "Plugins / Panels", title: "MQTT", subtitle: "MQTT Bridge",
        actions: [{ label: "Try again", symbol: "arrow.clockwise", command: `${ID}.retry` }] },
      // Three strips: Commander lays eight figures to a strip, which cuts labels and values
      // off beside the aside.
      { kind: "fact_column", source: SOURCES.figures },
      { kind: "fact_column", source: SOURCES.traffic },
      { kind: "fact_column", source: SOURCES.recorder },
      { kind: "callout", title: "Message feed", source: SOURCES.feed },
      { kind: "tree", title: "Topics", source: SOURCES.topics, command: `${ID}.topic`, empty: "No topics recorded" },
      { kind: "setting_row", title: "Pause live updates", source: SOURCES.feed,
        control: { type: "toggle", command: `${ID}.pause` } },
      { kind: "live_list", title: "Messages", source: SOURCES.events, command: `${ID}.inspect`, empty: "No messages recorded" },
      { kind: "aside", title: "Payload", children: [{ kind: "inspector", source: SOURCES.inspector, format: "plain" }] },
    ],
  };
}

function setMessages(next) {
  messages = next;
  if (selected !== null && !events(messages, selected).selection) selected = null;
}

function clearBridge() {
  status = null;
  topics = topicTree([]);
  path = null;
  topicID = "all";
  messages = [];
  held = [];
  selected = null;
}

function stop() {
  connection?.abort();
  connection = undefined;
}

function restart() {
  stop();
  if (!opened) return;
  connection = new AbortController();
  void readFeed(connection.signal);
}

function listing(value, key) {
  if (!Array.isArray(value?.[key])) throw new Error("Invalid bridge snapshot");
  return value[key];
}

async function readFeed(signal) {
  let failures = 0;
  while (!signal.aborted) {
    let timeout;
    const attempt = new AbortController();
    const active = AbortSignal.any([signal, attempt.signal]);
    let address;
    try {
      address = await readBridgeURL(process.env.AGENT_COMMANDER_PLUGIN_DATA);
    } catch {
      if (signal.aborted) return;
      clearBridge();
      origin = undefined;
      link = "invalid";
      publishSoon();
      return;
    }
    if (signal.aborted) return;
    try {
      if (origin !== address) {
        if (origin !== undefined) clearBridge();
        origin = address;
      }
      if (!address) {
        link = "unconfigured";
        publishSoon();
        return;
      }
      link = "connecting";
      publishSoon();
      const subscribedPath = path;
      const filter = new URLSearchParams(subscribedPath === null ? {} : { filter: subscribedPath + "/#" });
      const backlog = new URLSearchParams(filter);
      backlog.set("limit", String(HISTORY_LIMIT));
      const stream = filter.size ? `/api/stream?${filter}` : "/api/stream";
      const [brokerInfo, topicsInfo, messagesInfo] = await Promise.all([
        snapshot(address, "/api/status", active),
        snapshot(address, "/api/topics", active),
        snapshot(address, `/api/messages?${backlog}`, active),
      ]);
      if (active.aborted) return;
      const initial = broker(brokerInfo);
      if (!initial) throw new Error("Invalid bridge status");
      const entries = listing(topicsInfo, "topics");
      const recent = listing(messagesInfo, "messages").map(message)
        .filter((item) => item && branchMatches(item.topic, subscribedPath));
      const restarted = status && (initial.uptime_seconds + 1 < status.uptime_seconds ||
        initial.messages_recorded < status.messages_recorded);
      if (restarted) {
        held = [];
        selected = null;
        messages = [];
      }
      status = initial;
      topics = topicTree(entries);

      if (paused) {
        const visible = new Set(messages.map((item) => item.seq));
        held = merge(held, recent.filter((item) => !visible.has(item.seq)));
      } else {
        setMessages(merge([], recent));
      }
      link = "live";
      publishSoon();

      let topicsRecorded = initial.messages_recorded;
      let refreshing = false;
      function refreshTopics() {
        if (timeout || refreshing || status.messages_recorded === topicsRecorded) return;
        timeout = setTimeout(async () => {
          timeout = undefined;
          refreshing = true;
          const target = status.messages_recorded;
          try {
            const next = await snapshot(address, "/api/topics", active);
            if (!active.aborted) {
              topics = topicTree(listing(next, "topics"));
              topicsRecorded = target;
              publishSoon();
            }
          } catch { /* Keep the last tree and try again on the next status frame. */ }
          finally {
            refreshing = false;
            if (!active.aborted && status.messages_recorded !== target) refreshTopics();
          }
        }, 400);
      }

      await follow(address, stream, active, (event) => {
        if (active.aborted) return;
        const item = message(event);
        if (item) {
          if (!branchMatches(item.topic, subscribedPath)) return;
          if (paused) {
            if (!messages.some(({ seq }) => seq === item.seq)) held = merge(held, [item]);
          } else setMessages(merge(messages, [item]));
        } else {
          const next = broker(event);
          if (!next) return;
          if (next.uptime_seconds + 1 < status.uptime_seconds || next.messages_recorded < status.messages_recorded) {
            // A bridge restart can reuse sequence numbers. Re-read the snapshots.
            messages = [];
            held = [];
            selected = null;
            attempt.abort();
            return;
          }
          status = next;
          refreshTopics();
        }
        failures = 0;
        publishSoon();
      });
    } catch {
      // Reconnect and re-read the snapshots after a transport or data error.
    } finally {
      attempt.abort();
      clearTimeout(timeout);
    }
    if (signal.aborted) return;
    link = "offline";
    publishSoon();
    failures += 1;
    try { await wait(Math.min(2000 * failures, 10_000), undefined, { signal }); }
    catch { return; }
  }
}

function rpcError(code, message) {
  return Object.assign(new Error(message), { code });
}

function command({ command, args }) {
  switch (command) {
    case `${ID}.retry`:
      restart();
      return {};
    case `${ID}.topic`: {
      if (!topics.paths.has(args?.id)) throw rpcError(-32602, "Unknown topic node");
      if (args.id !== topicID) {
        topicID = args.id;
        path = topics.paths.get(topicID);
        setMessages(messages.filter((item) => branchMatches(item.topic, path)));
        held = [];
        restart();
        publishSoon();
      }
      return { selected: topicID };
    }
    case `${ID}.inspect`:
      if (!events(messages, null).items.some((item) => item.id === args?.id)) {
        throw rpcError(-32602, "Message is no longer in the list");
      }
      selected = args.id;
      publishSoon();
      return { selected };
    case `${ID}.pause`:
      if (typeof args?.value !== "boolean") throw rpcError(-32602, "Expected a boolean");
      paused = args.value;
      if (!paused) {
        setMessages(merge(messages, held));
        held = [];
      }
      publishSoon();
      return { paused };
    default:
      throw rpcError(-32602, "Unknown page command");
  }
}

function handle({ method, params, id }) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: MCP_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
        capabilities: { tools: {}, experimental: { agentcommander: { api: "1" } } },
        serverInfo: { name: ID, version: manifest.version },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: toolDefinitions };
    case "tools/call":
      return callTool(params);
    case "agentcommander/page/render":
    case "agentcommander/page/command":
    case "agentcommander/page/open":
    case "agentcommander/page/close":
      if (params?.page !== PAGE) throw rpcError(-32602, "Unknown page");
      break;
    default:
      if (method.startsWith("notifications/")) return undefined;
      throw rpcError(-32601, "Method not found");
  }

  if (method === "agentcommander/page/render") return { tree: tree(), data: values() };
  if (method === "agentcommander/page/command") return command(params);
  if (id !== undefined) throw rpcError(-32600, "Expected a notification");
  if (method === "agentcommander/page/open" && !opened) {
    opened = true;
    restart();
    publishSoon();
  } else if (method === "agentcommander/page/close" && opened) {
    opened = false;
    stop();
    clearTimeout(flushTimer);
    flushTimer = undefined;
    published.clear();
  }
}

const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  let request;
  try { request = JSON.parse(line, (key, value, context) =>
    key === "since" ? preserveInteger(key, value, context) : value); } catch { return; }
  if (typeof request?.method !== "string") return;
  try {
    const result = await handle(request);
    if (request.id !== undefined) send({ id: request.id, result: result ?? {} });
  } catch (error) {
    if (request.id !== undefined) send({ id: request.id,
      error: { code: error.code ?? -32603, message: error.code ? error.message : "Internal error" } });
  }
});
input.on("close", () => {
  stop();
  process.exit(0);
});
