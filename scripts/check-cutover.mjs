// Exercise Commander's real install, grant and publisher-pin checks offline.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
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
const pageOnly = join(root, "page-only");
const sourceBuilt = process.env.MQTT_LEGACY_PLUGIN;
const gh = join(root, "bin");
const project = join(root, "project");
const otherProject = join(root, "other-project");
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
  for (const directory of [legacy, pageOnly, gh, project, otherProject]) mkdirSync(directory, { mode: 0o700 });
  // A synthetic registration fixture. These schemas do not claim legacy MCP compatibility.
  writeFileSync(join(legacy, "plugin.json"), JSON.stringify({
    schema: 2, id, version: oldVersion, api: "1", name: "Synthetic legacy MQTT",
    runtime: { command: ["node", "fixture.mjs"] },
    settings_schema: { type: "object", properties: {
      bridge_url: { type: "string", pattern: "^http://[^/]+(:[0-9]+)?/?$", maxLength: 200 },
      topics: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 256 } },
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
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  const pageArchive = execFileSync("git", ["archive", "v1.0.1", "plugin"], { cwd: checkout });
  execFileSync("tar", ["-xf", "-", "-C", pageOnly, "--strip-components", "1"], { input: pageArchive });
  const previousPage = release(pageOnly, repo, "1.0.1", newKey, "previous-page");
  const target = release(pluginDir, repo, manifest.version, newKey, "target");
  writeFileSync(join(root, "releases.json"), JSON.stringify(index));

  function exerciseUpgrade(directory, expectedVersion, kind) {
    const granted = legacyState("granted-" + kind);
    const old = cli(granted, ["install", directory]);
    assert.equal(old.version, expectedVersion);
    assert.equal(old.source, undefined);
    assert.deepEqual(old.tools.map(({ mcp_tool }) => mcp_tool).sort(), [...toolNames].sort());

    const settings = { bridge_url: "http://127.0.0.1:1", topics: ["fixture/#"] };
    for (const name of toolNames) {
      cli(granted, ["grant", id + "." + name + "@1", "--project", project, "--settings", JSON.stringify(settings)]);
    }
    cli(granted, ["grant", id + ".broker_status@1", "--project", otherProject]);
    cli(granted, ["grant", id + ".read_messages@1", "--project", otherProject, "--settings",
      JSON.stringify({ topics: ["other/+"] })]);
    const data = join(granted, "plugins", id, "data");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const sentinel = join(data, "sentinel.txt");
    writeFileSync(sentinel, "synthetic local data");
    const grantFile = join(granted, "tool-grants.json");
    const previous = readFileSync(grantFile);

    const staged = cli(granted, ["install", previousPage]);
    const refusal = cli(granted, ["consent", id, "--key", staged.source.publisher_key.fingerprint,
      "--digest", staged.digest], /would leave grants it can't serve/);
    for (const name of toolNames) assert.ok(refusal.includes(id + "." + name + "@1"));
    assert.deepEqual(readFileSync(grantFile), previous);
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic local data");
    assert.equal(cli(granted, ["list"])[0].version, old.version);
    console.log("PASS " + kind + " legacy install refuses the page-only replacement and preserves grants and data");
    cli(granted, ["discard", id]);

    const candidate = cli(granted, ["install", target]);
    assert.equal(candidate.key_status, "new");
    assert.equal(candidate.consent_required, true);
    assert.equal(candidate.installed_version, old.version);
    assert.equal(cli(granted, ["list"])[0].version, old.version);
    const installed = cli(granted, ["consent", id, "--key", candidate.source.publisher_key.fingerprint,
      "--digest", candidate.digest]);
    assert.equal(installed.version, manifest.version);
    assert.equal(installed.source.publisher_key.fingerprint, candidate.source.publisher_key.fingerprint);
    assert.deepEqual(readFileSync(grantFile), previous);
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic local data");
    for (const prior of old.tools) {
      const tool = installed.tools.find(({ id }) => id === prior.id);
      assert.ok(tool, prior.id);
      assert.equal(tool.version, prior.version, prior.id);
      assert.ok(!tool.action || tool.action === "read", prior.id);
      if (kind === "source-built") {
        assert.deepEqual(tool.input_schema, prior.input_schema, prior.id);
      }
    }
    assert.deepEqual(cli(granted, ["list"])[0].tools, installed.tools);
    console.log("PASS " + kind + " local legacy install upgrades after explicit publisher consent and preserves every grant and data");
  }

  exerciseUpgrade(legacy, oldVersion, "synthetic");
  // The optional package must be an independently verified source build and outside this checkout.
  if (sourceBuilt) {
    const fixture = realpathSync(sourceBuilt);
    const location = relative(realpathSync(checkout), fixture);
    assert.ok(isAbsolute(location) || location.startsWith("../"), "keep the legacy fixture outside this checkout");
    const historical = JSON.parse(readFileSync(join(fixture, "plugin.json"), "utf8"));
    assert.equal(historical.id, id);
    assert.equal(historical.version, "0.2.0");
    assert.deepEqual(historical.command, ["bin/mqttbridge", "mcp"]);
    exerciseUpgrade(fixture, historical.version, "source-built");
  }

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

  const pinnedPage = legacyState("pinned-page");
  const existingPage = install(pinnedPage, previousPage);
  const pageData = join(pinnedPage, "plugins", id, "data");
  mkdirSync(pageData, { recursive: true, mode: 0o700 });
  const pageSettings = join(pageData, "bridge.json");
  const pageConfig = JSON.stringify({ bridge_url: "http://127.0.0.1:1" });
  writeFileSync(pageSettings, pageConfig, { mode: 0o600 });
  const pinnedUpgrade = cli(pinnedPage, ["install", target]);
  assert.equal(pinnedUpgrade.key_status, "pinned");
  assert.equal(pinnedUpgrade.consent_required, true);
  assert.ok(pinnedUpgrade.new_capabilities.some(({ kind, value }) => kind === "env" && value === "MQTT_BRIDGE_URL"));
  const updatedPage = cli(pinnedPage, ["consent", id, "--key", pinnedUpgrade.source.publisher_key.fingerprint,
    "--digest", pinnedUpgrade.digest]);
  assert.equal(updatedPage.version, manifest.version);
  assert.equal(updatedPage.source.publisher_key.fingerprint, existingPage.source.publisher_key.fingerprint);
  assert.equal(readFileSync(pageSettings, "utf8"), pageConfig);
  console.log("PASS pinned page-only install keeps its publisher and page configuration after capability consent");

  const clean = legacyState("clean");
  const installed = install(clean, target);
  assert.equal(installed.version, manifest.version);
  assert.equal(installed.source.repository, repo);
  assert.ok(installed.contributes.pages.some(({ id }) => id === manifest.id + ".overview"));
  assert.deepEqual(installed.tools.map(({ mcp_tool }) => mcp_tool).sort(), [...toolNames].sort());
  assert.deepEqual(installed.env_allow, ["MQTT_BRIDGE_URL"]);
  console.log("PASS clean signed install stages, consents and registers the declarative page and four read tools");
} finally {
  rmSync(root, { recursive: true, force: true });
}
