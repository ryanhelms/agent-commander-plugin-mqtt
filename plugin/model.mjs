import { createHash } from "node:crypto";

export const HISTORY_LIMIT = 100;
const MAX_LIST_BYTES = 44 * 1024;
const MAX_TREE_BYTES = 44 * 1024;
const MAX_NODES = 300;
const MAX_DEPTH = 32;
const MAX_PAYLOAD = 6000;
const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

function clip(value, length) {
  if (typeof value !== "string") return "";
  return value.length <= length ? value : value.slice(0, length).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function validTopic(topic) {
  return typeof topic === "string" && topic.length > 0 &&
    Buffer.byteLength(topic) <= 65535 && !/[\0+#]/.test(topic);
}

export function branchMatches(topic, path) {
  return path === null || topic === path || topic.startsWith(path + "/");
}

export function message(value) {
  if (!Number.isSafeInteger(value?.seq) || value.seq < 0 || !validTopic(value.topic)) return null;
  const payload = typeof value.payload === "string" ? value.payload : "";
  const binary = value.encoding === "base64";
  const size = binary ? Buffer.byteLength(payload, "base64") : Buffer.byteLength(payload);
  return {
    seq: value.seq, topic: value.topic, payload: clip(payload, MAX_PAYLOAD),
    size: number(value.size ?? size), binary, clipped: payload.length > MAX_PAYLOAD,
    truncated: value.truncated === true, retain: value.retain === true,
    qos: number(value.qos), client: clip(value.client, 240),
    time: typeof value.time === "string" && Number.isFinite(Date.parse(value.time)) ? clip(value.time, 60) : "",
  };
}

export function merge(current, incoming) {
  const bySequence = new Map(current.map((item) => [item.seq, item]));
  for (const item of incoming) {
    if (!bySequence.has(item.seq)) bySequence.set(item.seq, item);
  }
  return [...bySequence.values()].sort((a, b) => b.seq - a.seq).slice(0, HISTORY_LIMIT);
}

export function broker(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !(typeof value.uptime_seconds === "number" || typeof value.mqtt_address === "string" ||
        typeof value.messages_recorded === "number")) return null;
  const fields = ["uptime_seconds", "clients_connected", "subscriptions", "messages_received", "messages_sent",
    "retained", "topics", "topics_dropped", "messages_recorded"];
  return Object.fromEntries(fields.map((key) => [key, number(Math.floor(value[key]))]));
}

export function figures(status, link) {
  const tone = link === "live" ? "working" : link === "offline" || link === "invalid" ? "failure" : "neutral";
  const label = { live: "Running", offline: "Offline", connecting: "Connecting",
    unconfigured: "Setup needed", invalid: "Invalid configuration" }[link];
  const state = { label: "Broker", value: label, tone };
  const count = (label, key) => ({ label, value: status ? String(status[key]) : "—" });
  // One strip per subject, in reading order. A strip holds at most five cells, so a label
  // and its value fit beside the Payload aside. Without a snapshot the Broker state stands
  // alone, so its longest wording has the whole strip, and the counters hold their places.
  const traffic = [count("Received", "messages_received"), count("Sent", "messages_sent"), count("Retained", "retained")];
  const recorder = [count("Topics", "topics"), count("Recorded", "messages_recorded")];
  if (!status) return { connection: { facts: [state] }, traffic: { facts: traffic }, recorder: { facts: recorder } };
  const seconds = status.uptime_seconds;
  const uptime = seconds >= 86400 ? `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h`
    : seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
    : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  if (status.topics_dropped) recorder.push({ label: "Topics dropped", value: String(status.topics_dropped), tone: "attention" });
  return {
    connection: { facts: [state, { label: "Uptime", value: uptime },
      count("Clients", "clients_connected"), count("Subscriptions", "subscriptions")] },
    traffic: { facts: traffic },
    recorder: { facts: recorder },
  };
}

export function topicTree(entries) {
  const root = { children: new Map(), count: 0 };
  let truncated = false;
  let nodes = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!validTopic(entry?.topic)) continue;
    const levels = entry.topic.split("/", MAX_DEPTH + 1);
    if (levels.length > MAX_DEPTH) {
      truncated = true;
      continue;
    }
    let parent = root;
    let path = "";
    const count = number(entry.count);
    const ancestors = [root];
    for (const [index, level] of levels.entries()) {
      path = index === 0 ? level : path + "/" + level;
      if (!parent.children.has(level)) {
        const title = clip(level, 160) || "(empty level)";
        const cost = Buffer.byteLength(JSON.stringify(title)) + 140;
        if (nodes >= MAX_NODES || bytes + cost > MAX_TREE_BYTES) {
          truncated = true;
          break;
        }
        parent.children.set(level, { path, title, count: 0, children: new Map() });
        nodes += 1;
        bytes += cost;
      }
      parent = parent.children.get(level);
      ancestors.push(parent);
    }
    for (const node of ancestors) node.count = Math.min(Number.MAX_SAFE_INTEGER, node.count + count);
  }

  const paths = new Map([["all", null]]);
  function wire(node) {
    const id = createHash("sha256").update(node.path).digest("hex");
    paths.set(id, node.path);
    const value = { id, title: node.title, count: node.count };
    const children = sorted(node);
    if (children.length) value.children = children;
    return value;
  }
  function sorted(node) {
    return [...node.children.values()].sort((a, b) => a.title.localeCompare(b.title)).map(wire);
  }
  return { nodes: [{ id: "all", title: "All topics", count: root.count }, ...sorted(root)], paths, truncated };
}

export function events(messages, selected) {
  const items = [];
  let bytes = 0;
  for (const event of messages) {
    const item = { id: String(event.seq), title: clip(event.topic, 240),
      detail: event.binary ? `Binary · ${event.size} bytes` : clip(event.payload.replace(/\s+/g, " "), 140) };
    if (event.time) item.time = event.time;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > MAX_LIST_BYTES) break;
    items.push(item);
  }
  return items.some((item) => item.id === selected) ? { items, selection: selected } : { items };
}

export function inspector(event) {
  if (!event) return { fields: [], text: "Choose a message to read its payload." };
  let text = event.payload;
  let shortened = event.clipped;
  if (!event.binary && !event.clipped && !event.truncated) {
    try {
      const formatted = JSON.stringify(JSON.parse(text), null, 2);
      shortened = formatted.length > MAX_PAYLOAD;
      text = clip(formatted, MAX_PAYLOAD);
    } catch { /* Show plain text. */ }
  }
  const fields = [
    ["Topic", clip(event.topic, 500)], ["Sequence", String(event.seq)], ["Time", event.time || "—"],
    ["Size", `${event.size} bytes`], ["QoS", String(event.qos)], ["Retained", event.retain ? "Yes" : "No"],
    ["Encoding", event.binary ? "Base64" : "UTF-8"],
  ];
  if (event.client) fields.push(["Client", event.client]);
  if (event.truncated || shortened) {
    fields.push(["Payload", "Truncated"]);
  }
  return { fields: fields.map(([label, value]) => ({ label, value })), text };
}
