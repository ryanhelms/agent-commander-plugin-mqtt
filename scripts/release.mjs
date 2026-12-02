#!/usr/bin/env node
// Builds the assets of one signed Agent Commander plugin release in dist/:
//
//   <id>-<version>.tar.gz     the plugin folder, with plugin.json at its root
//   plugin-release.json       the statement: repository, tag, plugin, archive digest and size
//   plugin-release.json.sig   the Ed25519 signature over the exact statement bytes
//   publisher.pem             the Ed25519 public key
//
// It uses only Node built-ins and tar. It reads:
//
//   PLUGIN_SIGNING_KEY_FILE   path to the Ed25519 private key (PEM). Required.
//   GITHUB_REPOSITORY         owner/repo of the release. Set by GitHub Actions.
//   GITHUB_REF_NAME           the release tag, such as v1.0.0. Set by GitHub Actions.
//   PLUGIN_DIR                the plugin folder. Default: plugin
//   DIST_DIR                  the output folder. Default: dist (emptied first)
//
// Usage: node scripts/release.mjs

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const ID_RULE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const TAG_RULE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const REPOSITORY_RULE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const ASSET_RULE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function required(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is not set`);
  return value;
}

const pluginDir = resolve(process.env.PLUGIN_DIR || "plugin");
const distDir = resolve(process.env.DIST_DIR || "dist");
const repository = required("GITHUB_REPOSITORY");
const tag = required("GITHUB_REF_NAME");
const keyFile = required("PLUGIN_SIGNING_KEY_FILE");

if (!REPOSITORY_RULE.test(repository) || repository.endsWith(".git") || repository.split("/")[1].startsWith(".")) {
  fail(`GITHUB_REPOSITORY ${JSON.stringify(repository)} is not owner/repo`);
}
if (!TAG_RULE.test(tag)) fail(`tag ${JSON.stringify(tag)} is not a valid release tag`);

const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
const { id, version } = manifest;
if (typeof id !== "string" || id.length > 64 || !ID_RULE.test(id)) fail(`plugin.json id ${JSON.stringify(id)} is invalid`);
if (typeof version !== "string" || version === "") fail("plugin.json has no version");
if (tag !== `v${version}`) fail(`tag ${tag} does not match plugin.json version ${version}; tag the release v${version}`);

const archive = `${id.replaceAll(".", "-")}-${version}.tar.gz`;
if (!ASSET_RULE.test(archive)) fail(`archive name ${archive} is invalid; simplify the version`);

let privateKey;
try {
  privateKey = createPrivateKey(readFileSync(keyFile));
} catch (error) {
  fail(`cannot read the signing key: ${error.message}`);
}
if (privateKey.asymmetricKeyType !== "ed25519") fail("the signing key is not an Ed25519 key");
const publicPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
const publicDer = createPublicKey(privateKey).export({ type: "spki", format: "der" });
const fingerprint = "sha256:" + createHash("sha256").update(publicDer).digest("hex");

// dist/ is emptied first, so refuse a folder whose removal would delete the
// checkout or the plugin, or one inside the plugin folder that would be packed.
const inside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
if (inside(process.cwd(), distDir)) fail(`DIST_DIR ${distDir} is this folder or one of its parents; use a folder of its own`);
if (inside(distDir, pluginDir) || inside(pluginDir, distDir)) fail(`DIST_DIR ${distDir} overlaps the plugin folder ${pluginDir}`);
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// Pack the folder's contents, not the folder, so plugin.json sits at the root.
// COPYFILE_DISABLE keeps macOS tar from adding ._ files.
const archivePath = join(distDir, archive);
execFileSync("tar", ["-czf", archivePath, "-C", pluginDir, "."], {
  env: { ...process.env, COPYFILE_DISABLE: "1" },
  stdio: ["ignore", "inherit", "inherit"],
});
const bytes = readFileSync(archivePath);
if (bytes.length === 0 || bytes.length > MAX_ARCHIVE_BYTES) fail(`${archive} is ${bytes.length} bytes; the limit is 256 MiB`);

const statement = Buffer.from(
  JSON.stringify(
    {
      schema: 1,
      repository,
      tag,
      id,
      version,
      assets: [{ platform: "any", name: archive, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }],
    },
    null,
    2,
  ) + "\n",
);
// Sign these exact bytes. Never rewrite plugin-release.json after this.
const signature = sign(null, statement, privateKey);
if (!verify(null, statement, publicPem, signature)) fail("the signature does not verify");

writeFileSync(join(distDir, "plugin-release.json"), statement);
writeFileSync(join(distDir, "plugin-release.json.sig"), signature);
writeFileSync(join(distDir, "publisher.pem"), publicPem);

for (const name of [archive, "plugin-release.json", "plugin-release.json.sig", "publisher.pem"]) {
  if (!existsSync(join(distDir, name))) fail(`${name} was not written`);
  console.log(`${name}\t${statSync(join(distDir, name)).size} bytes`);
}
console.log(`${id} ${version} for ${repository}@${tag}, signed by ${fingerprint}`);
