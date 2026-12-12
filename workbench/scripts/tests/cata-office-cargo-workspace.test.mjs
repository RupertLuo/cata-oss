import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sidecarRelativePath = "office/engine/apps/sheets/native/xlsx-engine";
const sidecarRoot = path.join(root, ...sidecarRelativePath.split("/"));

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function workspaceMembers(manifest) {
  const workspace = manifest.match(/^\[workspace\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/mu)?.[1] ?? "";
  const members = workspace.match(/^members\s*=\s*\[([\s\S]*?)^\]/mu)?.[1] ?? "";
  return [...members.matchAll(/^\s*"([^"]+)",?\s*$/gmu)].map((match) => match[1]);
}

function packageField(manifest, field) {
  const packageTable = manifest.match(/^\[package\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/mu)?.[1] ?? "";
  return packageTable.match(new RegExp(`^${field}\\s*=\\s*(.+?)\\s*$`, "mu"))?.[1];
}

test("the root Cargo workspace owns the XLSX sidecar exactly once", () => {
  const members = workspaceMembers(read("Cargo.toml"));
  assert.equal(members.filter((member) => member === sidecarRelativePath).length, 1);
});

test("the sidecar has no nested workspace or lock authority", () => {
  const manifest = read(`${sidecarRelativePath}/Cargo.toml`);
  assert.doesNotMatch(manifest, /^\[workspace\]\s*$/mu);
  assert.equal(fs.existsSync(path.join(sidecarRoot, "Cargo.lock")), false);
});

test("the sidecar preserves its imported package identity", () => {
  const manifest = read(`${sidecarRelativePath}/Cargo.toml`);
  assert.equal(packageField(manifest, "name"), '"xlsx-sidecar"');
  assert.equal(packageField(manifest, "version"), '"0.1.0"');
  assert.equal(packageField(manifest, "edition"), '"2024"');
  assert.equal(packageField(manifest, "license"), '"Apache-2.0"');
  assert.equal(packageField(manifest, "publish"), "false");
});

test("Cargo metadata emits the sidecar from the root target directory", () => {
  const metadata = JSON.parse(execFileSync(
    "cargo",
    ["metadata", "--format-version", "1", "--no-deps", "--locked"],
    { cwd: root, encoding: "utf8" },
  ));
  const sidecar = metadata.packages.find((pkg) => pkg.name === "xlsx-sidecar");
  assert.ok(sidecar);
  assert.deepEqual(
    sidecar.targets.filter((target) => target.kind.includes("bin")).map((target) => target.name),
    ["xlsx-sidecar"],
  );
  const artifact = process.platform === "win32" ? "xlsx-sidecar.exe" : "xlsx-sidecar";
  assert.equal(
    path.join(metadata.target_directory, "release", artifact),
    path.join(root, "target", "release", artifact),
  );
});
