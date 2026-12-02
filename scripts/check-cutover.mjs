// Exercise Commander's real install, grant and publisher-pin checks offline.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = fileURLToPath(new URL("../plugin", import.meta.url));
const releaseScript = fileURLToPath(new URL("./release.mjs", import.meta.url));
const agentctl = process.env.AGENTCTL || "agentctl";
const repo = "ryanhelms/agent-commander-plugin-mqtt";
const oldRepo = "fixture/legacy-mqtt";
const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
const { id } = manifest;
const oldVersion = "0.1.0";
// Public field-test inventory from Commander PR #159. Versions and schemas below are synthetic.
const toolNames = ["broker_status", "list_sources", "list_topics", "read_messages"];
const root = mkdtempSync(join(tmpdir(), "mqtt-cutover-"));
const legacy = join(root, "legacy");
const gh = join(root, "bin");
const project = join(root, "project");
const index = {};

function makeKey(name) {
  const path = join(root, name + ".key");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return path;
}

function release(directory, repository, version, key, name) {
  const tag = "v" + version;
  const dist = join(root, name);
  execFileSync(process.execPath, [releaseScript], {
    env: { ...process.env, PLUGIN_DIR: directory, DIST_DIR: dist, GITHUB_REPOSITORY: repository,
      GITHUB_REF_NAME: tag, PLUGIN_SIGNING_KEY_FILE: key },
  });
  const ref = repository + "@" + tag;
  const assets = readdirSync(dist).map((name) => ({ name, size: statSync(join(dist, name)).size }));
  index[ref] = { tagName: tag, assets, dist };
  return ref;
}

function cli(home, args, expectedError) {
  const result = spawnSync(agentctl, ["plugin", ...args], {
    env: { HOME: home, AGENT_COMMANDER_HOME: home, AGENT_COMMANDER_SOCKET: join(home, "api.sock"),
      PATH: gh + ":" + process.env.PATH, MQTT_TEST_RELEASES: join(root, "releases.json") },
    encoding: "utf8", timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (expectedError) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expectedError);
    return result.stderr;
  }
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

function install(home, ref) {
  const staged = cli(home, ["install", ref]);
  assert.equal(staged.id, id);
  assert.equal(staged.key_status, "new");
  return cli(home, ["consent", id, "--key", staged.source.publisher_key.fingerprint, "--digest", staged.digest]);
}

function legacyState(name) {
  const home = join(root, name);
  mkdirSync(home, { mode: 0o700 });
  return home;
}

try {
  for (const directory of [legacy, gh, project]) mkdirSync(directory, { mode: 0o700 });
  // A synthetic registration fixture. These schemas do not claim legacy MCP compatibility.
  writeFileSync(join(legacy, "plugin.json"), JSON.stringify({
    schema: 2, id, version: oldVersion, api: "1", name: "Synthetic legacy MQTT",
    runtime: { command: ["node", "fixture.mjs"] },
    settings_schema: { type: "object", properties: {
      bridge_url: { type: "string" }, topics: { type: "array", items: { type: "string" } },
    } },
    contributes: { tools: toolNames.map((name) => ({
      id: id + "." + name, mcp_tool: name, version: 1, action: "read",
    })) },
  }));
  writeFileSync(join(legacy, "fixture.mjs"), `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === "initialize") result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1" },
  };
  if (method === "tools/list") result = { tools: ${JSON.stringify(toolNames)}.map((name) => ({
    name, description: "Synthetic registration fixture", inputSchema: { type: "object" },
  })) };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`);
  writeFileSync(join(gh, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const ref = option("--repo") + "@" + option("--");
const record = JSON.parse(fs.readFileSync(process.env.MQTT_TEST_RELEASES, "utf8"))[ref];
if (args[0] !== "release" || !record) process.exit(1);
if (args[1] === "view") process.stdout.write(JSON.stringify({ tagName: record.tagName, assets: record.assets }));
else if (args[1] === "download" && record.assets.some(({ name }) => name === option("--pattern"))) {
  process.stdout.write(fs.readFileSync(path.join(record.dist, option("--pattern"))));
} else process.exit(1);
`, { mode: 0o700 });

  const legacyKey = makeKey("legacy");
  const newKey = makeKey("new");
  const differentRepo = release(legacy, oldRepo, oldVersion, legacyKey, "old-repository");
  const differentKey = release(legacy, repo, oldVersion, legacyKey, "old-key");
  const target = release(pluginDir, repo, manifest.version, newKey, "target");
  writeFileSync(join(root, "releases.json"), JSON.stringify(index));

  const granted = legacyState("granted");
  cli(granted, ["install", legacy]);
  const settings = { bridge_url: "", topics: ["fixture/#"] };
  for (const name of toolNames) {
    cli(granted, ["grant", id + "." + name + "@1", "--project", project, "--settings", JSON.stringify(settings)]);
  }
  const data = join(granted, "plugins", id, "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const payload = join(data, "sentinel.txt");
  writeFileSync(payload, "synthetic local data");
  const grantFile = join(granted, "tool-grants.json");
  const previous = readFileSync(grantFile);
  const staged = cli(granted, ["install", target]);
  const refusal = cli(granted, ["consent", id, "--key", staged.source.publisher_key.fingerprint,
    "--digest", staged.digest], /would leave grants it can't serve/);
  for (const name of toolNames) assert.ok(refusal.includes(id + "." + name + "@1"));
  assert.deepEqual(readFileSync(grantFile), previous);
  assert.equal(readFileSync(payload, "utf8"), "synthetic local data");
  assert.equal(cli(granted, ["list"])[0].version, oldVersion);
  console.log("PASS granted legacy install refuses the page-only replacement and preserves grants and data");

  for (const [name, ref, error] of [
    ["repository-pin", differentRepo, /is installed from fixture\/legacy-mqtt, not/],
    ["key-pin", differentKey, /publisher key of adag\.mqtt changed/],
  ]) {
    const home = legacyState(name);
    const old = install(home, ref);
    cli(home, ["install", target], error);
    assert.deepEqual(cli(home, ["list"])[0].source, old.source);
    assert.deepEqual(cli(home, ["staged"]), []);
    console.log("PASS " + name + " refuses the replacement before staging");
  }

  const clean = legacyState("clean");
  const installed = install(clean, target);
  assert.equal(installed.version, manifest.version);
  assert.equal(installed.source.repository, repo);
  assert.ok(installed.contributes.pages.some(({ id }) => id === manifest.id + ".overview"));
  assert.deepEqual(installed.tools ?? [], []);
  console.log("PASS clean signed install stages, consents and registers the declarative page");
} finally {
  rmSync(root, { recursive: true, force: true });
}
