import { isIP } from "node:net";
import { snapshot } from "./bridge.mjs";

const MAX_PAYLOAD_BYTES = 2048;
const MAX_RESULT_BYTES = 56 * 1024;
const MAX_SEQUENCE = 18446744073709551615n;
const SETTINGS = "agentcommander/settings";

const objectSchema = (properties, required) => ({
  type: "object", additionalProperties: false,
  ...(properties && { properties }), ...(required && { required }),
});

export const toolDefinitions = [
  {
    name: "broker_status",
    description: "Read the bridge broker's address, uptime and counters.",
    inputSchema: objectSchema(),
  },
  {
    name: "list_sources",
    description: "Read the brokers mirrored by the bridge and their connection status.",
    inputSchema: objectSchema(),
  },
  {
    name: "list_topics",
    description: "Read topics in activity order, with counts and their last recorded messages.",
    inputSchema: objectSchema({
      filter: { type: "string", description: "MQTT topic filter such as plant/+/temp or plant/#; omit for every topic" },
    }),
  },
  {
    name: "read_messages",
    description: "Read the newest matching messages in ascending sequence order.",
    inputSchema: objectSchema({
      filter: { type: "string", description: "MQTT topic filter such as plant/line1/# or an exact topic" },
      limit: { type: "integer", description: "Newest messages to return, 1 to 100; default 20" },
      since: { type: "integer", minimum: 0, description: "Only messages with a sequence number above this, to page forward from an earlier read" },
    }, ["filter"]),
  },
];

// The bridge's sequence numbers and counters can exceed JavaScript's safe integer range.
export function preserveInteger(_key, value, context) {
  if (typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")) {
    return BigInt(context.source);
  }
  return value;
}

export function wireJSON(value) {
  return JSON.stringify(value, (_key, entry) => typeof entry === "bigint" ? JSON.rawJSON(String(entry)) : entry);
}

function toolError(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function authorizedOrigin(settings) {
  const address = settings.bridge_url || process.env.MQTT_BRIDGE_URL || "http://127.0.0.1:18830";
  const match = /^http:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.]+):(\d+)\/?$/i.exec(address);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return null;
  const host = match[1].replace(/^\[|\]$/g, "");
  if (host === "localhost") return new URL(address).origin;

  // Check the input literal before WHATWG URL normalization accepts shorthand IPv4 forms.
  const family = isIP(host);
  if (!family) return null;
  const url = new URL(address);
  const normalized = url.hostname.replace(/^\[|\]$/g, "");
  if (normalized === "::1") return url.origin;
  if (family === 4) {
    const [a, b] = normalized.split(".").map(Number);
    if (a === 127 || (a === 100 && b >= 64 && b <= 127)) return url.origin;
  }
  // IPv4-mapped IPv6 literals follow the same address policy as their IPv4 form.
  if (/^::ffff:(?:7f[0-9a-f]{2}|64[4-7][0-9a-f]):[0-9a-f]+$/.test(normalized)) return url.origin;
  return null;
}

function validFilter(filter) {
  if (typeof filter !== "string" || !filter || Buffer.byteLength(filter) > 1024 || filter.includes("\0")) return false;
  const levels = filter.split("/");
  return levels.every((level, index) => (!level.includes("+") || level === "+") &&
    (!level.includes("#") || (level === "#" && index === levels.length - 1)));
}

function matches(filter, topic) {
  const requested = filter.split("/");
  const actual = topic.split("/");
  if (topic.startsWith("$") && ["#", "+"].includes(requested[0])) return false;
  for (const [index, level] of requested.entries()) {
    if (level === "#") return true;
    if (index >= actual.length || (level !== "+" && level !== actual[index])) return false;
  }
  return requested.length === actual.length;
}

function coversSource(filters, prefix) {
  return filters.length === 0 || filters.some((filter) => {
    const first = filter.split("/", 1)[0];
    return first === prefix || first === "+" || first === "#";
  });
}

function fields(value, names) {
  if (!object(value)) throw new Error("Invalid bridge record");
  const entries = names.filter((name) => Object.hasOwn(value, name)).map((name) => [name, value[name]]);
  if (entries.some(([, field]) => field !== null && !["string", "number", "bigint", "boolean"].includes(typeof field))) {
    throw new Error("Invalid bridge field");
  }
  return Object.fromEntries(entries);
}

function source(value) {
  const projected = fields(value, ["id", "name", "url", "topics", "prefix", "added_by", "added_at"]);
  if (Object.hasOwn(value, "status")) {
    projected.status = fields(value.status, ["broker", "prefix", "topics", "connected", "messages", "last_error", "since"]);
  }
  return projected;
}

function brokerStatus(value) {
  const projected = fields(value, ["version", "mqtt_address", "uptime_seconds", "clients_connected", "subscriptions",
    "messages_received", "messages_sent", "retained", "topics", "messages_recorded", "topics_dropped"]);
  projected.sources = value.sources == null ? null : records(value, "sources").map(source);
  return projected;
}

function records(value, name) {
  if (value?.[name] == null && object(value)) return [];
  if (!Array.isArray(value?.[name])) throw new Error("Invalid bridge response");
  return value[name];
}

function message(value) {
  const result = fields(value, ["seq", "time", "topic", "payload", "encoding", "size", "truncated", "qos", "retain", "client"]);
  if (typeof result.payload === "string" && Buffer.byteLength(result.payload) > MAX_PAYLOAD_BYTES) {
    result.payload = new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(result.payload).subarray(0, MAX_PAYLOAD_BYTES), { stream: true });
    result.truncated = true;
  }
  return result;
}

function topic(value) {
  const projected = fields(value, ["topic", "count", "last_seen"]);
  if (value.last?.topic === value.topic) projected.last = message(value.last);
  return projected;
}

function validSequence(value) {
  return ((typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "bigint") &&
    value >= 0 && value <= MAX_SEQUENCE;
}

function topicResults(visible) {
  const topics = [];
  let bytes = 96; // Space for the array wrapper and omission metadata.
  let omitted = 0;
  for (const row of visible) {
    const size = Buffer.byteLength(wireJSON(row)) + 1;
    if (bytes + size > MAX_RESULT_BYTES) {
      omitted++;
      continue;
    }
    bytes += size;
    topics.push(row);
  }
  return omitted ? { topics, omitted, hint: "Narrow the filter to see the remaining topics." } : { topics };
}

function messageResults(visible, limit) {
  const latest = visible.slice(-limit);
  let start = latest.length;
  let bytes = 72; // Space for the array wrapper and paging metadata.
  while (start > 0) {
    const size = Buffer.byteLength(wireJSON(latest[start - 1])) + 1;
    if (bytes + size > MAX_RESULT_BYTES) break;
    bytes += size;
    start--;
  }
  const result = { messages: latest.slice(start) };
  if (start > 0) result.omitted_older = start;
  if (latest.length) result.next_since = latest.at(-1).seq;
  return result;
}

function argumentError(name, args, schema) {
  if (!object(args) || Object.keys(args).some((key) => !Object.hasOwn(schema.properties ?? {}, key))) {
    return "Invalid tool arguments";
  }
  if ((name === "read_messages" || Object.hasOwn(args, "filter")) &&
      !(name === "list_topics" && args.filter === "") && !validFilter(args.filter)) return "Invalid MQTT topic filter";
  if (Object.hasOwn(args, "limit") && (!Number.isInteger(args.limit) || args.limit < 0 || args.limit > 100)) {
    return "Limit must be 1 to 100";
  }
  if (Object.hasOwn(args, "since") && !validSequence(args.since)) return "Invalid message sequence";
  return null;
}

export async function callTool(params) {
  const name = params?.name;
  const definition = toolDefinitions.find((tool) => tool.name === name);
  if (!definition) return toolError("Unknown MQTT tool");
  const args = params.arguments === undefined ? {} : params.arguments;
  const argumentProblem = argumentError(name, args, definition.inputSchema);
  if (argumentProblem) return toolError(argumentProblem);

  const settings = params._meta?.[SETTINGS] ?? {};
  if (!object(settings) || (Object.hasOwn(settings, "bridge_url") && typeof settings.bridge_url !== "string")) {
    return toolError("Invalid MQTT bridge grant settings");
  }
  const filters = name === "broker_status" || !Object.hasOwn(settings, "topics") ? [] : settings.topics;
  if (!Array.isArray(filters) || !filters.every(validFilter)) return toolError("Invalid project grant topic filter");

  try {
    const origin = authorizedOrigin(settings);
    if (!origin) return toolError("The MQTT bridge must use an HTTP loopback or tailnet origin with an explicit port");
    const get = (path) => snapshot(origin, path, undefined, {
      timeout: 3000, maxBytes: 16 * 1024 * 1024, reviver: preserveInteger,
    });
    const allowed = (row) => typeof row?.topic === "string" &&
      (!args.filter || matches(args.filter, row.topic)) &&
      (filters.length === 0 || filters.some((filter) => matches(filter, row.topic)));

    let result;
    switch (name) {
      case "broker_status":
        result = brokerStatus(await get("/api/status"));
        break;
      case "list_sources": {
        const sources = records(await get("/api/sources"), "sources");
        result = { sources: sources.filter((row) => coversSource(filters, row?.prefix)).map(source) };
        break;
      }
      case "list_topics": {
        const query = new URLSearchParams({ filter: args.filter ?? "" });
        const topics = records(await get("/api/topics?" + query), "topics");
        result = topicResults(topics.filter(allowed).map(topic));
        break;
      }
      case "read_messages": {
        const since = args.since ?? 0;
        const query = new URLSearchParams({ filter: args.filter, limit: "1000", since: String(since) });
        const messages = records(await get("/api/messages?" + query), "messages");
        const visible = messages.filter((row) => allowed(row) && validSequence(row.seq) && row.seq > since).map(message);
        result = messageResults(visible, args.limit || 20);
        break;
      }
    }
    const text = wireJSON(result);
    if (Buffer.byteLength(text) > MAX_RESULT_BYTES) return toolError("MQTT bridge result is too large");
    return { structuredContent: result, content: [{ type: "text", text }] };
  } catch {
    return toolError("Unable to read the MQTT bridge");
  }
}
