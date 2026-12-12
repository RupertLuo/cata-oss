import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareFunasrModelConfig } from "./funasr-model-config.mjs";

test("writes an atomic user config that points at the content-addressed model root", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "funasr-model-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundledConfig = path.join(root, "bundle", "config.json");
  const modelsRoot = path.join(root, "runtime-components", "components", "funasr", "a".repeat(64));
  const destinationRoot = path.join(root, "user-data", "funasr");
  await mkdir(path.dirname(bundledConfig), { recursive: true });
  await writeFile(bundledConfig, JSON.stringify({ models_dir: "models", output_dir: "artifacts", threads: 4 }));

  const result = await prepareFunasrModelConfig({ bundledConfig, modelsRoot, destinationRoot });
  assert.equal(result, path.join(destinationRoot, "config.json"));
  assert.deepEqual(JSON.parse(await readFile(result, "utf8")), {
    models_dir: path.resolve(modelsRoot),
    output_dir: "artifacts",
    threads: 4,
  });
  assert.equal(JSON.parse(await readFile(bundledConfig, "utf8")).models_dir, "models");
});

test("rejects invalid model and destination roots", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "funasr-model-config-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundledConfig = path.join(root, "config.json");
  await writeFile(bundledConfig, "{}\n");
  await assert.rejects(
    prepareFunasrModelConfig({ bundledConfig, modelsRoot: "relative", destinationRoot: root }),
    /absolute/u,
  );
  await assert.rejects(
    prepareFunasrModelConfig({ bundledConfig, modelsRoot: root, destinationRoot: "relative" }),
    /absolute/u,
  );
});

test("rejects malformed or non-object bundled config", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "funasr-model-config-malformed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundledConfig = path.join(root, "config.json");
  for (const value of ["not-json", "[]", "null"]) {
    await writeFile(bundledConfig, value);
    await assert.rejects(prepareFunasrModelConfig({
      bundledConfig,
      modelsRoot: path.join(root, "models"),
      destinationRoot: path.join(root, "destination"),
    }), /config/u);
  }
});
