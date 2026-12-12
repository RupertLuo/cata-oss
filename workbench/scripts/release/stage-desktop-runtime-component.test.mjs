import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDesktopRuntimeComponentInputs } from "./create-desktop-runtime-component-inputs.mjs";
import { stageDesktopRuntimeComponent } from "./stage-desktop-runtime-component.mjs";

test("stages only schema v2 FunASR data under the Workbench-owned boundary", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-component-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputRoot = path.join(root, "input");
  const source = path.join(root, "funasr-source");
  const output = path.join(root, "staged");
  await mkdir(path.join(source, "models"), { recursive: true });
  await writeFile(path.join(source, "models/model.bin"), "model");
  const desired = await createDesktopRuntimeComponentInputs({
    platform: "darwin-arm64",
    output: inputRoot,
  });
  const inputDocument = JSON.parse(await readFile(path.join(inputRoot, "funasr.json"), "utf8"));

  const staged = await stageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    output,
    funasrRoot: source,
    inputDocument,
  });
  assert.equal(staged.fingerprint, desired.components[0].fingerprint);
  assert.equal(await readFile(path.join(output, "funasr/models/model.bin"), "utf8"), "model");
  assert.deepEqual((await readdir(output)).sort(), ["component-input.json", "funasr"]);

  await assert.rejects(() => stageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    output: path.join(root, "legacy"),
    funasrRoot: source,
    inputDocument: { ...inputDocument, schemaVersion: 1 },
  }), /input document is invalid/u);
});

test("rejects a FunASR source symlink that escapes the materialized root", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-component-stage-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const inputRoot = path.join(root, "input");
  await mkdir(path.join(source, "models"), { recursive: true });
  await writeFile(path.join(root, "outside.bin"), "outside");
  await symlink("../../outside.bin", path.join(source, "models/model.bin"));
  await createDesktopRuntimeComponentInputs({ platform: "darwin-arm64", output: inputRoot });
  const inputDocument = JSON.parse(await readFile(path.join(inputRoot, "funasr.json"), "utf8"));
  await assert.rejects(() => stageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    output: path.join(root, "staged"),
    funasrRoot: source,
    inputDocument,
  }), /symlink escapes/u);
});
