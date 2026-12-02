import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ID = "adag.mqtt";
const PAGE = `${ID}.overview`;
const METHOD = "agentcommander/page";
const SERVER = fileURLToPath(new URL("../plugin/server.mjs", import.meta.url));
const manifest = JSON.parse(await readFile(new URL("../plugin/plugin.json", import.meta.url), "utf8"));
const declaredSources = new Set(manifest.contributes.pages.find(({ id }) => id === PAGE).sources);

async function until(read, description, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

async function startPlugin(t, bridgeURL) {
  const dataDir = await mkdtemp(join(tmpdir(), "mqtt-plugin-test-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  if (bridgeURL) {
    await writeFile(join(dataDir, "bridge.json"), JSON.stringify({ bridge_url: bridgeURL }), { mode: 0o600 });
  }

  const child = spawn(process.execPath, [SERVER], {
    env: { AGENT_COMMANDER_PLUGIN_DATA: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  let stderr = "";
  let nextID = 0;
  const replies = new Map();
  const sources = new Map();
  const updateSizes = [];
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, "2.0");
    if (message.id !== undefined) replies.set(message.id, message);
    if (message.method === `${METHOD}/data`) {
      assert.ok(declaredSources.has(message.params.source), message.params.source);
      updateSizes.push(Buffer.byteLength(JSON.stringify(message.params)));
      sources.set(message.params.source, message.params.value);
    }
  });

  function send(method, params, id) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
  }

  async function request(method, params) {
    const id = ++nextID;
    send(method, params, id);
    const response = await until(() => {
      assert.equal(child.exitCode, null, stderr);
      return replies.get(id);
    }, method);
    replies.delete(id);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result;
  }

  const init = await request("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(init.serverInfo.name, ID);
  send("notifications/initialized");
  return {
    render: () => request(`${METHOD}/render`, { page: PAGE }),
    open: () => send(`${METHOD}/open`, { page: PAGE }),
    close: () => send(`${METHOD}/close`, { page: PAGE }),
    press: (command, args) => request(`${METHOD}/command`, { page: PAGE, command: `${ID}.${command}`, args }),
    source: (name) => sources.get(`${ID}.${name}`),
    figureRow: (source) => sources.get(source)?.facts ?? [],
    updateSizes,
    async exit() {
      child.stdin.end();
      const [code, signal] = await Promise.race([closed, delay(2000, [null, "timeout"], { ref: false })]);
      assert.deepEqual([code, signal], [0, null], stderr);
    },
  };
}

function message(seq, topic, payload) {
  return {
    seq,
    topic,
    payload,
    time: "2026-01-02T03:04:05.123456789Z",
    encoding: "utf8",
    size: Buffer.byteLength(payload),
    qos: 1,
    retain: true,
    client: "synthetic-publisher",
  };
}

async function startBridge(t) {
  const branch = "zone é";
  const records = [
    message(1, `${branch}/temperature`, '{"degrees":21}'),
    message(2, "other/humidity", "synthetic reading"),
    message(3, `${branch}/pressure`, "synthetic pressure"),
  ];
  let status = { version: "fixture", uptime_seconds: 125, clients_connected: 2, subscriptions: 4, messages_received: 3, messages_recorded: 3, topics: 3, topics_dropped: 1 };
  const requests = [];
  const streams = new Set();
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const filter = searchParams.get("filter");
    requests.push({ method: req.method, pathname, filter, limit: searchParams.get("limit") });
    const sendJSON = (value) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (pathname === "/api/status") return sendJSON(status);
    if (pathname === "/api/topics") {
      const counts = new Map();
      for (const record of records) counts.set(record.topic, (counts.get(record.topic) ?? 0) + 1);
      return sendJSON({ topics: [...counts].map(([topic, count]) => ({ topic, count })) });
    }
    if (pathname === "/api/messages") {
      const selected = filter?.endsWith("/#") ? filter.slice(0, -2) : filter;
      return sendJSON({ messages: records.filter(({ topic }) => !selected || topic === selected || topic.startsWith(`${selected}/`)) });
    }
    if (pathname === "/api/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": fixture connected\r\n\r\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    branch,
    requests,
    streams,
    publish(record) {
      records.push(record);
      status = { ...status, messages_received: records.length, messages_recorded: records.length };
      for (const stream of streams) {
        // Split an event between writes and place a status after it as a processing marker.
        stream.write(`data: ${JSON.stringify(record)}\r\n`);
        stream.write(`\r\ndata: ${JSON.stringify(status)}\n\n`);
      }
    },
  };
}

function findNode(nodes, title) {
  for (const node of nodes ?? []) {
    if (node.title === title) return node;
    const found = findNode(node.children, title);
    if (found) return found;
  }
}

const eventIDs = (source) => source?.items?.map(({ id }) => id) ?? [];

test("renders the MQTT overview without a configured bridge and stops at EOF", { timeout: 10000 }, async (t) => {
  const plugin = await startPlugin(t);
  const rendered = await plugin.render();
  const kinds = rendered.tree.nodes.flatMap((node) => [node.kind, ...(node.children ?? []).map(({ kind }) => kind)]);
  for (const kind of ["fact_column", "tree", "live_list", "inspector"]) assert.ok(kinds.includes(kind), kind);
  assert.deepEqual(eventIDs(rendered.data[`${ID}.events`]), []);
  plugin.open();
  await until(() => /configur|offline/i.test(JSON.stringify(plugin.source("feed") ?? rendered.data[`${ID}.feed`]) ?? ""), "missing bridge status");
  await plugin.exit();
});

test("reads the disposable bridge and filters, pauses, inspects and closes its live stream", { timeout: 18000 }, async (t) => {
  const bridge = await startBridge(t);
  const plugin = await startPlugin(t, bridge.url);
  const rendered = await plugin.render();
  const figureSources = rendered.tree.nodes.filter(({ kind }) => kind === "fact_column").map(({ source }) => source);
  const figureRows = () => figureSources.map((source) => plugin.figureRow(source));
  plugin.open();
  plugin.open();
  const branch = await until(() => findNode(plugin.source("topics")?.nodes, bridge.branch), "topic branch");
  assert.equal(branch.count, 2);
  assert.ok(findNode(branch.children, "temperature"));
  assert.ok(findNode(plugin.source("topics").nodes, "other"));
  await until(() => eventIDs(plugin.source("events")).join() === "3,2,1", "newest-first message backfill");
  const rows = await until(() => {
    const currentRows = figureRows();
    return currentRows.flat().length === 10 && currentRows;
  }, "all broker figures, including topics dropped");
  assert.ok(rows.every((row) => row.length <= 5), "keep figure strips within the native QA width budget");
  assert.deepEqual(Object.fromEntries(rows.flat().map(({ label, value }) => [label, value])), {
    Broker: "Running", Uptime: "2m 5s", Clients: "2", Subscriptions: "4", Received: "3",
    Sent: "0", Retained: "0", Topics: "3", Recorded: "3", "Topics dropped": "1",
  });
  await until(() => bridge.streams.size === 1, "the single live subscription");
  assert.equal(bridge.requests.filter(({ pathname }) => pathname === "/api/stream").length, 1);

  await plugin.press("topic", { id: branch.id });
  const filter = `${bridge.branch}/#`;
  await until(() => bridge.requests.some((req) => req.pathname === "/api/stream" && req.filter === filter), "filtered event stream");
  await until(() => eventIDs(plugin.source("events")).join() === "3,1", "filtered event rows");
  assert.ok(bridge.requests.some((req) => req.pathname === "/api/messages" && req.filter === filter && req.limit === "100"));
  await until(() => bridge.streams.size === 1, "replacement stream to settle");

  await plugin.press("pause", { value: true });
  const live = message(4, `${bridge.branch}/temperature`, '{"degrees":22,"unit":"°C"}');
  bridge.publish(live);
  await until(() => figureRows().flat().some(({ label, value }) => label === "Received" && value === "4"), "status following the paused message");
  assert.deepEqual(eventIDs(plugin.source("events")), ["3", "1"]);
  await plugin.press("pause", { value: false });
  await until(() => eventIDs(plugin.source("events")).join() === "4,3,1", "buffered message after resume");

  await plugin.press("inspect", { id: "4" });
  const inspector = await until(() => {
    const value = plugin.source("inspector");
    return value?.text?.includes("degrees") && value;
  }, "selected payload");
  assert.deepEqual(JSON.parse(inspector.text), JSON.parse(live.payload));
  assert.ok(inspector.fields.some(({ value }) => value === live.topic));
  assert.ok(inspector.fields.some(({ label, value }) => /^qos$/i.test(label) && value === "1"));

  await plugin.press("topic", { id: "all" });
  await until(() => eventIDs(plugin.source("events")).join() === "4,3,2,1", "return to all topics");
  assert.ok(bridge.requests.every(({ method }) => method === "GET"));
  assert.ok(plugin.updateSizes.length > 0 && plugin.updateSizes.every((size) => size <= 65536));

  plugin.close();
  await until(() => bridge.streams.size === 0, "page close to release the stream");
  plugin.open();
  await until(() => bridge.streams.size === 1, "a new stream after reopening the page");
  await plugin.exit();
  await until(() => bridge.streams.size === 0, "stdin EOF to release the stream");
});
